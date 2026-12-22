import { describe, expect, it, vi } from 'vitest';

import { AgentBotRouterModelUnavailable } from '../agentBotRoutingRuntime';
import { resolveAgentBotMainChatRoute, resolveAgentBotModelImageSupport } from '../agentBotMainChatRoute';

const configured = {
  harness: 'codex' as const,
  providerId: 'openai',
  model: 'gpt-5.6-sol',
  effort: 'low',
  fastMode: false as const,
};
const message = (model: string) => `Main-chat model ${model} is unavailable.`;

describe('resolveAgentBotMainChatRoute', () => {
  it('leaves the default logic untouched when no main-chat model is configured', async () => {
    const resolve = vi.fn();
    expect(await resolveAgentBotMainChatRoute({ configured: null, resolve, unavailableMessage: message })).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('resolves the configured local model and keeps its effort', async () => {
    const resolve = vi.fn().mockResolvedValue({
      agentKind: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: 'low',
    });
    expect(await resolveAgentBotMainChatRoute({ configured, resolve, unavailableMessage: message })).toEqual({
      agentKind: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: 'low',
    });
    expect(resolve).toHaveBeenCalledWith({
      agentKind: 'codex', model: 'gpt-5.6-sol', providerId: 'openai', effort: 'low',
    });
  });

  it('never silently substitutes another model', async () => {
    const resolve = vi.fn().mockResolvedValue({
      agentKind: 'codex', providerId: 'openai', model: 'another-model', effort: '',
    });
    await expect(resolveAgentBotMainChatRoute({ configured, resolve, unavailableMessage: message }))
      .rejects.toBeInstanceOf(AgentBotRouterModelUnavailable);
    resolve.mockResolvedValue({ agentKind: 'codex', providerId: null, model: 'gpt-5.6-sol', effort: '' });
    await expect(resolveAgentBotMainChatRoute({ configured, resolve, unavailableMessage: message }))
      .rejects.toMatchObject({
        model: 'gpt-5.6-sol',
        clarification: 'Main-chat model gpt-5.6-sol is unavailable.',
      });
    resolve.mockRejectedValue(new Error('missing'));
    await expect(resolveAgentBotMainChatRoute({ configured, resolve, unavailableMessage: message }))
      .rejects.toBeInstanceOf(AgentBotRouterModelUnavailable);
  });

  it('rejects ACP or remote routes even if they were written by an older build', async () => {
    const resolve = vi.fn();
    await expect(resolveAgentBotMainChatRoute({
      configured: { ...configured, harness: 'acp', providerId: 'plugin:demo' }, resolve, unavailableMessage: message,
    })).rejects.toBeInstanceOf(AgentBotRouterModelUnavailable);
    await expect(resolveAgentBotMainChatRoute({
      configured: { ...configured, agentDeviceId: 'device-b' }, resolve, unavailableMessage: message,
    })).rejects.toBeInstanceOf(AgentBotRouterModelUnavailable);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('resolveAgentBotModelImageSupport', () => {
  it('reads declared modalities and explicit supportsImageInput overrides without hardcoding false', () => {
    const providers = [
      {
        id: 'openai',
        removed: false,
        models: {
          codex: [
            { id: 'vision-model', name: 'Vision', efforts: [], modalities: { input: ['text', 'image'], output: ['text'] } },
            { id: 'text-only', name: 'Text', efforts: [], modalities: { input: ['text'], output: ['text'] } },
            { id: 'overridden-off', name: 'Off', efforts: [], modalities: { input: ['text', 'image'], output: ['text'] }, supportsImageInput: false },
            { id: 'overridden-on', name: 'On', efforts: [], modalities: { input: ['text'], output: ['text'] }, supportsImageInput: true },
          ],
        },
      },
      {
        id: 'magpie',
        removed: true,
        models: {
          'claude-code': [
            { id: 'removed-model', name: 'Removed', efforts: [], modalities: { input: ['text', 'image'], output: ['text'] } },
          ],
        },
      },
    ];
    expect(resolveAgentBotModelImageSupport(providers as never, { agentKind: 'codex', providerId: 'openai', model: 'vision-model' })).toBe(true);
    expect(resolveAgentBotModelImageSupport(providers as never, { agentKind: 'codex', providerId: 'openai', model: 'text-only' })).toBe(false);
    expect(resolveAgentBotModelImageSupport(providers as never, { agentKind: 'codex', providerId: 'openai', model: 'overridden-off' })).toBe(false);
    expect(resolveAgentBotModelImageSupport(providers as never, { agentKind: 'codex', providerId: 'openai', model: 'overridden-on' })).toBe(true);
    expect(resolveAgentBotModelImageSupport(providers as never, { agentKind: 'codex', providerId: 'openai', model: 'unknown' })).toBe(false);
    expect(resolveAgentBotModelImageSupport(providers as never, { agentKind: 'claude-code', providerId: 'magpie', model: 'removed-model' })).toBe(false);
  });
});
