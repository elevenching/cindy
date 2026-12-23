import { describe, expect, it, vi } from 'vitest';

import { AgentBotRouterModelUnavailable } from '../agentBotRoutingRuntime';
import { resolveAgentBotMainChatRoute, resolveAgentBotModelImageSupport, selectAgentBotMainChatSelection } from '../agentBotMainChatRoute';

const selected = {
  agentKind: 'codex' as const,
  providerId: 'openai',
  model: 'gpt-5.6-sol',
  effort: 'low',
  fastMode: false,
};
const message = (model: string) => `Main-chat model ${model} is unavailable.`;
const noPlugin = vi.fn().mockResolvedValue(null);

describe('resolveAgentBotMainChatRoute', () => {
  it('resolves the model selected for the main chat without any fallback', async () => {
    const resolveBuiltin = vi.fn().mockResolvedValue({
      agentKind: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: 'low', fastMode: false,
    });
    expect(await resolveAgentBotMainChatRoute({
      selected, resolveBuiltin, resolvePlugin: noPlugin, unavailableMessage: message,
    })).toEqual({
      agentKind: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: 'low',
    });
    expect(resolveBuiltin).toHaveBeenCalledWith({
      agentKind: 'codex', model: 'gpt-5.6-sol', providerId: 'openai', effort: 'low',
    });
    expect(noPlugin).not.toHaveBeenCalled();
  });

  it('uses the selected plugin engine model through its own resolver', async () => {
    const resolveBuiltin = vi.fn();
    const resolvePlugin = vi.fn().mockResolvedValue({
      providerId: 'acp-plugin:demo:agy', model: 'deepseek-flash', effort: 'high',
    });
    expect(await resolveAgentBotMainChatRoute({
      selected: {
        agentKind: 'acp', providerId: 'acp-plugin:demo:agy', model: 'deepseek-flash', effort: 'high',
      },
      resolveBuiltin,
      resolvePlugin,
      unavailableMessage: message,
    })).toEqual({
      agentKind: 'acp', providerId: 'acp-plugin:demo:agy', model: 'deepseek-flash', effort: 'high',
    });
    expect(resolvePlugin).toHaveBeenCalledWith({
      model: 'deepseek-flash', providerId: 'acp-plugin:demo:agy', effort: 'high',
    });
    expect(resolveBuiltin).not.toHaveBeenCalled();
  });

  it('fails clearly instead of substituting another model', async () => {
    const resolveBuiltin = vi.fn().mockResolvedValue({
      agentKind: 'codex', providerId: 'openai', model: 'another-model', effort: '',
    });
    await expect(resolveAgentBotMainChatRoute({
      selected, resolveBuiltin, resolvePlugin: noPlugin, unavailableMessage: message,
    })).rejects.toBeInstanceOf(AgentBotRouterModelUnavailable);
    resolveBuiltin.mockResolvedValue({ agentKind: 'codex', providerId: null, model: 'gpt-5.6-sol', effort: '' });
    await expect(resolveAgentBotMainChatRoute({
      selected, resolveBuiltin, resolvePlugin: noPlugin, unavailableMessage: message,
    })).rejects.toMatchObject({
      model: 'gpt-5.6-sol',
      clarification: 'Main-chat model gpt-5.6-sol is unavailable.',
    });
    resolveBuiltin.mockRejectedValue(new Error('missing'));
    await expect(resolveAgentBotMainChatRoute({
      selected, resolveBuiltin, resolvePlugin: noPlugin, unavailableMessage: message,
    })).rejects.toBeInstanceOf(AgentBotRouterModelUnavailable);
  });

  it('rejects an empty selection or unavailable plugin engine model', async () => {
    const resolveBuiltin = vi.fn();
    await expect(resolveAgentBotMainChatRoute({
      selected: null, resolveBuiltin, resolvePlugin: noPlugin, unavailableMessage: message,
    })).rejects.toBeInstanceOf(AgentBotRouterModelUnavailable);
    await expect(resolveAgentBotMainChatRoute({
      selected: { agentKind: 'acp', providerId: 'acp-plugin:demo:agy', model: 'gone', effort: '' },
      resolveBuiltin,
      resolvePlugin: vi.fn().mockResolvedValue(null),
      unavailableMessage: message,
    })).rejects.toBeInstanceOf(AgentBotRouterModelUnavailable);
    expect(resolveBuiltin).not.toHaveBeenCalled();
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
    expect(resolveAgentBotModelImageSupport(providers as never, { agentKind: 'acp', providerId: 'acp-plugin:demo:agy', model: 'vision-model' })).toBe(false);
  });
});

describe('selectAgentBotMainChatSelection', () => {
  const fallback = {
    agentKind: 'claude-code' as const,
    providerId: 'magpie',
    model: 'qoder-cn/dfmodel',
    effort: 'high',
    fastMode: false,
  };

  it('prefers a pending cross-engine switch profile over the stale effective runtime profile', () => {
    expect(selectAgentBotMainChatSelection({
      effective: fallback,
      pendingMutation: {
        profile: {
          agentKind: 'codex',
          providerId: 'magpie',
          model: 'codex/gpt-6.3-astra',
          effort: 'medium',
          fastMode: false,
        },
      },
    }, fallback)).toEqual({
      agentKind: 'codex',
      providerId: 'magpie',
      model: 'codex/gpt-6.3-astra',
      effort: 'medium',
      fastMode: false,
    });
  });

  it('falls back to effective profile and then session fallback when no pending switch exists', () => {
    const effective = {
      agentKind: 'codex' as const,
      providerId: 'openai',
      model: 'gpt-5.6-sol',
      effort: 'low',
      fastMode: true,
    };
    expect(selectAgentBotMainChatSelection({ effective, pendingMutation: null }, fallback)).toEqual(effective);
    expect(selectAgentBotMainChatSelection(null, fallback)).toEqual(fallback);
  });
});
