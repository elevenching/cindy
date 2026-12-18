import type { RequestTransformCtx } from '@cindy/anthropic-compat-proxy';

const pending = new Map<string, Set<number>>();
let sequence = 0;

export function observeClaudeModelWait(
  { method, url, headers }: RequestTransformCtx,
  resolveSession: (sdkSessionId: string) => string | null,
) {
  const sdkId = headers['x-claude-code-session-id'];
  if (!sdkId || headers['x-cindy-pi-session-id'] || method !== 'POST' || url.split('?')[0] !== '/v1/messages') return;
  const sessionId = resolveSession(sdkId);
  if (!sessionId) return;
  const requests = pending.get(sessionId) ?? new Set<number>();
  const id = ++sequence;
  requests.add(id);
  pending.set(sessionId, requests);
  return () => {
    requests.delete(id);
    if (!requests.size && pending.get(sessionId) === requests) pending.delete(sessionId);
  };
}

export function captureClaudeModelWait(sessionId: string) {
  const baseline = sequence;
  return () => {
    const requests = pending.get(sessionId);
    if (requests) for (const id of requests) if (id > baseline) return true;
    return false;
  };
}
