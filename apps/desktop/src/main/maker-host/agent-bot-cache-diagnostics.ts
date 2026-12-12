import { createHmac, randomBytes } from 'node:crypto';

const MAX_OBSERVED_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_ITEMS = 512;
const MAX_BASELINES = 32;
const fingerprintKey = randomBytes(32);

type Transport = 'websocket' | 'http';
type RequestSnapshot = { upstream: string; settings: string; input: string[] };
type Baseline = {
  request?: RequestSnapshot;
  responseId: string | undefined;
  output: string[] | undefined;
  completedAt: number;
  cachedTokens: number | undefined;
};
type Comparison = {
  prefix: 'unavailable' | 'no-baseline' | 'upstream-changed' | 'settings-changed' | 'input-changed' | 'preserved';
  priorInputItems?: number;
  commonInputItems?: number;
};
type UpstreamUsage = { inputTokens?: number; cachedTokens?: number };
type Attempt = {
  comparison: Comparison;
  transport: Transport;
  request: 'full' | 'continuation' | 'unavailable';
  fingerprint?: string;
  unavailableReason?: 'invalid-body' | 'missing-baseline' | 'upstream-mismatch' | 'previous-response-mismatch'
    | 'missing-prior-input' | 'missing-prior-output' | 'invalid-input' | 'too-many-items';
  sincePriorCompletionMs?: number;
  priorCachedTokens?: number;
  usage?: UpstreamUsage;
};
type Trace = { attempt?: Attempt };
const active = new Map<string, Trace>();
const baselines = new Map<string, Baseline>();

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parse(message: Buffer): Record<string, unknown> | undefined {
  if (message.length > MAX_OBSERVED_BYTES) return;
  try { return object(JSON.parse(message.toString('utf8'))); } catch { return; }
}

function fingerprint(value: unknown): string {
  return createHmac('sha256', fingerprintKey).update(JSON.stringify(value)).digest('hex');
}

function fingerprintItems(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.length <= MAX_INPUT_ITEMS ? value.map(fingerprint) : undefined;
}

function responseFingerprint(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? fingerprint(value) : undefined;
}

function compare(request: RequestSnapshot | undefined, previous: RequestSnapshot | undefined): Comparison {
  if (!request) return { prefix: 'unavailable' };
  if (!previous) return { prefix: 'no-baseline' };
  if (request.upstream !== previous.upstream) return { prefix: 'upstream-changed' };
  if (request.settings !== previous.settings) return { prefix: 'settings-changed' };
  let commonInputItems = 0;
  const priorInputItems = previous.input.length;
  while (commonInputItems < priorInputItems && request.input[commonInputItems] === previous.input[commonInputItems]) {
    commonInputItems += 1;
  }
  return { prefix: commonInputItems === priorInputItems ? 'preserved' : 'input-changed', priorInputItems, commonInputItems };
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function beginAgentBotCacheDiagnostic(threadId: string) {
  const trace: Trace = {};
  active.set(threadId, trace);
  return {
    sample() {
      const attempt = trace.attempt;
      if (!attempt) return { observation: 'request-not-observed' as const };
      const { comparison, usage, ...request } = attempt;
      return {
        observation: usage?.cachedTokens !== undefined ? 'reported' as const : 'cache-usage-not-observed' as const,
        ...request,
        ...comparison,
        ...usage,
      };
    },
    close() {
      if (active.get(threadId) === trace) active.delete(threadId);
    },
  };
}

export function observeAgentBotCacheRequest(threadId: string, transport: Transport, upstreamBase: string, message: Buffer) {
  const trace = active.get(threadId);
  if (!trace) return;
  const body = parse(message);
  const prior = baselines.get(threadId);
  const upstream = fingerprint(upstreamBase.replace(/\/+$/, ''));
  const previousResponseId = responseFingerprint(body?.previous_response_id);
  const continuation = body?.previous_response_id != null;
  let input = fingerprintItems(body?.input);
  let unavailableReason: Attempt['unavailableReason'];
  if (!body) unavailableReason = 'invalid-body';
  else if (!input) unavailableReason = Array.isArray(body.input) ? 'too-many-items' : 'invalid-input';
  else if (continuation) {
    if (!prior) unavailableReason = 'missing-baseline';
    else if (!previousResponseId || prior.responseId !== previousResponseId) unavailableReason = 'previous-response-mismatch';
    else if (!prior.request) unavailableReason = 'missing-prior-input';
    else if (prior.request.upstream !== upstream) unavailableReason = 'upstream-mismatch';
    else if (!prior.output) unavailableReason = 'missing-prior-output';
    else input = [...prior.request.input, ...prior.output, ...input];
  }
  if (input && input.length > MAX_INPUT_ITEMS) unavailableReason = 'too-many-items';
  const settings = body && fingerprint([
    body.model, body.instructions, body.tools, body.tool_choice, body.parallel_tool_calls,
    body.reasoning, body.text, body.include, body.service_tier, body.truncation,
    body.prompt_cache_key, body.prompt_cache_retention, body.prompt_cache_options,
  ]);
  const snapshot = settings && input && !unavailableReason ? { upstream, settings, input } : undefined;
  const attempt: Attempt = {
    transport,
    request: body ? (continuation ? 'continuation' : 'full') : 'unavailable',
    comparison: compare(snapshot, prior?.request),
    ...(unavailableReason && { unavailableReason }),
    ...(snapshot && { fingerprint: fingerprint(snapshot).slice(0, 24) }),
    ...(prior && {
      sincePriorCompletionMs: Math.round(performance.now() - prior.completedAt),
      priorCachedTokens: prior.cachedTokens,
    }),
  };
  trace.attempt = attempt;
  let responseId: string | undefined;
  const receive = (event: unknown) => {
    if (active.get(threadId) !== trace || trace.attempt !== attempt || attempt.usage) return;
    const envelope = object(event);
    const response = object(envelope?.response) ?? envelope;
    const id = responseFingerprint(response?.id);
    if (envelope?.type === 'response.created') {
      responseId ??= id;
      return;
    }
    if (!response || (responseId && responseId !== id) || (response.status != null && response.status !== 'completed')) return;
    if (envelope?.type !== 'response.completed' && envelope?.type !== 'response.done'
      && !(transport === 'http' && response.status === 'completed' && response === envelope)) return;
    const usage = object(response.usage);
    attempt.usage = {
      inputTokens: tokenCount(usage?.input_tokens ?? usage?.prompt_tokens),
      cachedTokens: tokenCount(object(usage?.input_tokens_details)?.cached_tokens
        ?? object(usage?.prompt_tokens_details)?.cached_tokens ?? usage?.cache_read_input_tokens ?? usage?.prompt_cache_hit_tokens),
    };
    baselines.delete(threadId);
    baselines.set(threadId, {
      request: snapshot, responseId: id, output: fingerprintItems(response.output),
      completedAt: performance.now(), cachedTokens: attempt.usage.cachedTokens,
    });
    if (baselines.size > MAX_BASELINES) {
      const oldest = baselines.keys().next().value;
      if (oldest !== undefined) baselines.delete(oldest);
    }
  };
  return {
    receive,
    receiveFrame(message: Buffer) {
      if (message.length <= MAX_OBSERVED_BYTES && (message.includes('"response.completed"')
        || message.includes('"response.created"') || message.includes('"response.done"'))) receive(parse(message));
    },
  };
}

export function clearAgentBotCacheDiagnostics(): void {
  active.clear();
  baselines.clear();
}
