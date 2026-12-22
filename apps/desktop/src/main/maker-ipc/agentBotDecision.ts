import type { AgentBotTargetIntent } from '../../shared/buddyParallelDm.js';
import type { RouteTarget } from './agentBotDuplex.js';

export class AgentBotDecisionProblem extends Error {
  constructor(readonly reason: 'assignment' | 'evidence' | 'coverage' | 'scope' | 'format' | 'reference' | 'target', message: string) {
    super(message);
  }
}

export type AgentBotControl = AgentBotTargetIntent | 'restore' | 'cancel_execution';

export interface AgentBotAuthority {
  mode?: 'now' | 'if_ready';
  confirmationId?: string;
  retain?: true;
  groupScope?: 'each' | 'all';
}

export interface AgentBotAction extends AgentBotAuthority {
  id: string;
  action: AgentBotControl;
  part?: string;
  executionId?: string;
  conditions?: string[];
}

export interface AgentBotControlFacts {
  text: string;
  pinned?: string;
  requested: AgentBotAction[];
  candidates: { id: string; archived?: boolean; executionIds?: string[] }[];
  confirmation?: { id: string; action: AgentBotControl; publicationId: string; retain?: boolean };
  mixed?: boolean;
}

export interface AgentBotControlGrant {
  id: string;
  action: AgentBotControl;
  executionId?: string;
  revision?: string;
  alreadyArchived?: true;
  requiresConfirmation?: true;
  confirmationId?: string;
  ifReady: boolean;
  retain: boolean;
  scope: 'each' | 'all';
}

function jsonObjectSource(text: string) {
  const source = text.trim().replace(/^\uFEFF/u, '');
  const fenced = /^`{3}(?:json)?\s*([\s\S]*?)\s*`{3}$/i.exec(source);
  if (fenced) return fenced[1]!;
  const start = source.indexOf('{');
  if (start < 0) return source;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < source.length; index++) {
    const char = source[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (char === '{') depth++;
    if (char === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  return source;
}

export const MAX_AGENT_BOT_DIRECT_REPLY_CHARS = 65_536;

export function isJsonObjectOutput(text: string): boolean {
  const source = text.trim().replace(/^\uFEFF/u, '');
  return source.startsWith('{') || /^`{3}(?:json)?\s*\{/i.test(source);
}

export function unwrapPlainJsonReplyEnvelope(text: string): string | undefined {
  if (!isJsonObjectOutput(text)) return undefined;
  const source = text.trim().replace(/^\uFEFF/u, '');
  const fenced = /^`{3}(?:json)?\s*([\s\S]*?)\s*`{3}$/i.exec(source);
  const candidate = fenced ? fenced[1]! : source;
  let value: unknown;
  try {
    value = JSON.parse(candidate);
  } catch {
    return undefined;
  }
  if (!value || Array.isArray(value) || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!keys.every(key => key === 'reply' || key === 'targets')) return undefined;
  if (Object.hasOwn(record, 'targets') && (!Array.isArray(record.targets) || record.targets.length > 0)) {
    return undefined;
  }
  if (typeof record.reply !== 'string') return undefined;
  const reply = record.reply.trim();
  if (!reply || reply.length > MAX_AGENT_BOT_DIRECT_REPLY_CHARS) return undefined;
  return reply;
}

const CLOSEOUT_REFUSAL_RE = /(?:不要|不得|不必|无需|暂不|禁止|先别|do not|never)\s*(?:直接)?(?:收尾|关闭|关掉|close\s*out)/iu;
const ARCHIVE_REFUSAL_RE = /(?:不要|不得|不必|无需|暂不|禁止|先别|do not|never)\s*(?:直接)?(?:归档|archive)/iu;
const CLOSEOUT_QUESTION_CLAUSE_RE = /[^。！!\n]*(?:收尾|关闭|关掉|归档|close\s*out|archive)[^。！!\n]*[？?]/iu;
const CONDITIONAL_CLOSEOUT_CLAUSE_RE = /(?:如果|若|要是|倘若|假如|假设|只要|一旦)\s*[^。！!\n]{0,30}(?:就|则|再)?\s*(?:关闭|关掉|收尾|归档|结束|close\s*out|archive|close)/iu;
const CONDITIONAL_APPROVAL_CLOSEOUT_RE = /(?:没问题|可以|ok|行|无误)(?:的话)?(?:就|再)\s*(?:关闭|关掉|收尾|归档|结束|close\s*out|archive|close)/iu;
const ENGLISH_CONDITIONAL_CLOSEOUT_RE = /\bif\b[^.!\n]{0,40}\b(?:close\s*out|archive|close)\b/iu;

export function isCloseoutRefused(text: string, includeArchive = false): boolean {
  return /[?？]$/u.test(text.trim())
    || CLOSEOUT_REFUSAL_RE.test(text)
    || (includeArchive && ARCHIVE_REFUSAL_RE.test(text));
}

export function isUnconditionalCloseoutBlocked(text: string, includeArchive = false): boolean {
  return isCloseoutRefused(text, includeArchive)
    || CLOSEOUT_QUESTION_CLAUSE_RE.test(text)
    || CONDITIONAL_CLOSEOUT_CLAUSE_RE.test(text)
    || CONDITIONAL_APPROVAL_CLOSEOUT_RE.test(text)
    || ENGLISH_CONDITIONAL_CLOSEOUT_RE.test(text);
}

export function agentBotDecisionObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(jsonObjectSource(text));
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected a structured decision.');
  return value as Record<string, unknown>;
}

function evaluateAgentBotActions(input: AgentBotControlFacts): { grants: AgentBotControlGrant[]; reason?: string } {
  const { requested, candidates, confirmation } = input;
  if (!requested.length || requested.length > 24) return { grants: [], reason: 'requested_count' };
  if (!input.text.trim()) return { grants: [], reason: 'empty_text' };
  if (new Set(requested.map(item => item.id)).size !== requested.length) return { grants: [], reason: 'duplicate_target' };
  const scope = requested[0]!.groupScope ?? 'each';
  if (scope === 'all' && requested.length < 2) return { grants: [], reason: 'group_scope_size' };
  const grants: AgentBotControlGrant[] = [];
  for (const item of requested) {
    const candidate = candidates.find(entry => entry.id === item.id);
    if (!candidate) return { grants: [], reason: 'candidate_missing' };
    const alreadyArchived = Boolean(candidate.archived)
      && (item.action === 'closeout' || item.action === 'closeout_only' || item.action === 'archive_only');
    if (!alreadyArchived && Boolean(candidate.archived) !== (item.action === 'restore')) {
      return { grants: [], reason: 'archive_state_mismatch' };
    }
    if (input.pinned && input.pinned !== item.id) return { grants: [], reason: 'pinned_mismatch' };
    if ((item.groupScope ?? 'each') !== scope) return { grants: [], reason: 'group_scope_mismatch' };
    if (item.part !== undefined && (!item.part.trim() || !input.text.includes(item.part)
      || (!input.mixed && requested.length === 1 && item.part.trim() !== input.text.trim()))) {
      return { grants: [], reason: 'part_mismatch' };
    }
    if (item.conditions?.some(condition => !condition.trim() || !input.text.includes(condition))) {
      return { grants: [], reason: 'condition_mismatch' };
    }
    if (item.action === 'cancel_execution' ? !item.executionId || !candidate.executionIds?.includes(item.executionId)
      : item.executionId !== undefined) {
      return { grants: [], reason: 'execution_mismatch' };
    }
    if (item.mode === 'if_ready' && item.action !== 'closeout' && item.action !== 'closeout_only' && item.action !== 'archive_only') {
      return { grants: [], reason: 'mode_mismatch' };
    }
    if (item.confirmationId !== undefined || item.retain) {
      if (!confirmation || requested.length !== 1 || item.confirmationId !== confirmation.publicationId
        || confirmation.id !== item.id || confirmation.action !== item.action
        || (item.retain && (!confirmation.retain || (item.action !== 'closeout' && item.action !== 'closeout_only')))) {
        return { grants: [], reason: 'confirmation_mismatch' };
      }
    }
    grants.push({ id: item.id, action: item.action, executionId: item.executionId,
      ...(alreadyArchived && { alreadyArchived: true as const }),
      ...(item.confirmationId && { requiresConfirmation: true as const, confirmationId: item.confirmationId }),
      ifReady: item.mode === 'if_ready', retain: item.retain === true, scope });
  }
  return { grants };
}

export function explainAgentBotActionRejection(input: AgentBotControlFacts): string | undefined {
  return evaluateAgentBotActions(input).reason;
}

export function authorizeAgentBotActions(input: AgentBotControlFacts): AgentBotControlGrant[] {
  return evaluateAgentBotActions(input).grants;
}

export function agentBotDeliveryReady(inputId: string, projects: readonly {
  inputIds: readonly string[];
  delivery?: { clientId: string };
  view: { phase: string };
  evidence?: string;
  conclusion?: string;
}[]) {
  const related = projects.filter(project => project.inputIds.includes(inputId));
  return related.length > 0 && related.every(project => project.view.phase === 'completed'
    && project.delivery?.clientId && project.conclusion?.trim() && project.evidence?.trim());
}

export function agentBotAssignmentCoverage(text: string, targets: readonly RouteTarget[]) {
  const covered = new Uint8Array(text.length);
  for (const target of targets) {
    const part = target.part?.trim() || text;
    let cursor = 0;
    for (const segment of part.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
      const start = text.indexOf(segment, cursor);
      if (start < 0) return false;
      cursor = start + segment.length;
      covered.fill(1, start, cursor);
    }
    for (const ref of target.context?.constraints ?? []) covered.fill(1, ref.start, ref.end);
  }
  return !/[^\s\p{P}]/u.test(text.split('').filter((_, index) => !covered[index]).join(''));
}
