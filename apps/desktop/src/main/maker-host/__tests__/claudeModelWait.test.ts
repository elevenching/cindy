import { describe, expect, it } from 'vitest';
import { captureClaudeModelWait, observeClaudeModelWait } from '../claude-model-wait.js';

describe('Claude model request lifetime', () => {
  const request = {
    method: 'POST', url: '/v1/messages?beta=true', reqId: 1,
    headers: { 'x-claude-code-session-id': 'sdk' },
  };

  it('isolates prior turns, concurrent requests and unrelated sessions', () => {
    const resolve = () => 'current';
    const previous = observeClaudeModelWait(request, resolve);
    const pending = captureClaudeModelWait('current');
    const unrelated = captureClaudeModelWait('other');
    expect(pending()).toBe(false);
    const first = observeClaudeModelWait(request, resolve);
    const second = observeClaudeModelWait({ ...request, reqId: 2 }, resolve);
    expect(pending()).toBe(true);
    expect(unrelated()).toBe(false);
    first?.();
    expect(pending()).toBe(true);
    second?.();
    expect(pending()).toBe(false);
    previous?.();
  });

  it('excludes token counting, unresolved identities and Pi traffic', () => {
    const pending = captureClaudeModelWait('probe');
    const resolve = () => 'probe';
    expect(observeClaudeModelWait({ ...request, url: '/v1/messages/count_tokens' }, resolve)).toBeUndefined();
    expect(observeClaudeModelWait(request, () => null)).toBeUndefined();
    expect(observeClaudeModelWait({ ...request, headers: {
      ...request.headers, 'x-cindy-pi-session-id': 'pi',
    } }, resolve)).toBeUndefined();
    expect(pending()).toBe(false);
  });
});
