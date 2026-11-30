/**
 * turnHeaderModel.test.ts
 * ---------------------------------------------------------------------------
 * 依据：桌面普通任务每回合需要稳定的执行器/模型归属、HH:MM:SS 墙上总耗时与 ACP 历史区间回退。
 * 覆盖缺口：既有用例仅测底部状态栏单一计时与工作组局部分段耗时，未覆盖 ChatMessage.executionModel 投射、跨引擎混合多轮投影、非边界 user 行过滤及 turn_status 插槽生成。
 * 最小失败输入：1) mapServerMessages 遗漏 user 行的 agentMeta.executionModel；2) 历史 ACP 回合无 turnDurationMs 时未回退到 response span；3) steer / pending / synthetic user 行被误当成独立回合边界。
 * tier: unit
 * 实测耗时：~15ms
 */

import { describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { PLUGIN_ENGINE_DEFAULT_MODEL, type PluginEngineView } from '../../../../shared/pluginEngines';
import type { Message } from '@/lib/ccAgent.types';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { TurnUsageDetails } from '../../../../shared/turnUsageDetails';
import {
  buildTurnHeaderProjection,
  formatTurnClockDuration,
  insertTurnStatusItems,
  resolveTurnExecutionIdentity,
  type TurnExecutionContext,
} from '../turnHeaderModel';
import type { RenderItem } from '../messageWorkGroups';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  create: vi.fn(async () => ({})),
  updateContent: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => null),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

import { makerChatStore } from '@/lib/makerChatStore';

const t = ((key: string) => {
  if (key === 'newChat.pluginEngines.defaultModel') return 'Default model';
  if (key === 'newChat.pluginEngines.genericName') return 'Plugin Engine';
  return key;
}) as unknown as TFunction;

const pluginEngines: readonly PluginEngineView[] = [
  {
    key: 'antigravity:default',
    providerId: 'acp-plugin:antigravity:default',
    name: 'Antigravity',
    models: [
      { id: 'orchestrator-neon', displayName: 'Google AI / Orchestrator (Neon)' },
    ],
    defaultModel: 'orchestrator-neon',
    efforts: [],
    defaultEffort: null,
    reportsUsage: false,
    supportsResume: true,
    capabilities: { streaming: true },
  } as unknown as PluginEngineView,
];

const sessionExecution: TurnExecutionContext = {
  agentKind: 'acp',
  model: 'orchestrator-neon',
  providerId: 'acp-plugin:antigravity:default',
  pluginEngines,
  providers: [
    {
      id: 'anthropic',
      name: 'Anthropic',
      models: {
        'claude-code': [
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', displayName: 'Claude Sonnet 4.6' },
        ],
      },
    },
    {
      id: 'openai',
      name: 'OpenAI',
      models: {
        codex: [{ id: 'gpt-5.4', displayName: 'GPT-5.4' }],
      },
    },
  ],
  builtinModels: [
    { id: 'pi-pro-preview', displayName: 'Pi Pro Preview' },
  ],
};

function msgItem(msg: ChatMessage, pending?: boolean): RenderItem {
  return {
    type: 'message',
    key: `msg-${msg.clientId}`,
    message: msg,
    ...(pending ? { pending: true } : {}),
  };
}

describe('formatTurnClockDuration', () => {
  it('formats zero, minute, and multi-hour durations as HH:MM:SS and rejects invalid values', () => {
    expect(formatTurnClockDuration(0)).toBe('00:00:00');
    expect(formatTurnClockDuration(128_400)).toBe('00:02:08');
    expect(formatTurnClockDuration(3 * 3600_000 + 15 * 60_000 + 28_000)).toBe('03:15:28');
    expect(formatTurnClockDuration(-1)).toBeNull();
    expect(formatTurnClockDuration(Number.NaN)).toBeNull();
    expect(formatTurnClockDuration(null)).toBeNull();
  });
});

describe('ChatMessage executionModel projection', () => {
  it('projects agentMeta.executionModel onto user ChatMessage rows via mapServerMessages', () => {
    const serverRows: Message[] = [
      {
        id: 'u-1',
        clientId: 'u-1',
        sessionId: 's-1',
        role: 'user',
        content: 'Inspect repository state',
        createdAt: '2026-11-30T10:00:00.000Z',
        agentMeta: {
          executionModel: {
            agentKind: 'acp',
            providerId: 'acp-plugin:antigravity:default',
            model: 'orchestrator-neon',
          },
        },
      } as Message,
      {
        id: 'a-1',
        clientId: 'a-1',
        sessionId: 's-1',
        role: 'assistant',
        content: 'Done.',
        createdAt: '2026-11-30T10:00:05.000Z',
      } as Message,
    ];

    const mapped = makerChatStore.__mapServerMessagesForTest(serverRows);
    expect(mapped[0]?.executionModel).toEqual({
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:default',
      model: 'orchestrator-neon',
    });
  });
});

describe('resolveTurnExecutionIdentity', () => {
  it('resolves ACP plugin engine + model display names and default model label', () => {
    expect(
      resolveTurnExecutionIdentity({
        executionModel: {
          agentKind: 'acp',
          providerId: 'acp-plugin:antigravity:default',
          model: 'orchestrator-neon',
        },
        sessionExecution,
        t,
      }),
    ).toEqual({
      executorLabel: 'Antigravity',
      modelLabel: 'Google AI / Orchestrator (Neon)',
    });

    expect(
      resolveTurnExecutionIdentity({
        executionModel: {
          agentKind: 'acp',
          providerId: 'acp-plugin:unknown',
          model: PLUGIN_ENGINE_DEFAULT_MODEL,
        },
        sessionExecution,
        t,
      }),
    ).toEqual({
      executorLabel: 'Plugin Engine',
      modelLabel: 'Default model',
    });
  });

  it('resolves built-in CC, Codex, and Pi executors with provider & builtinModels catalogs', () => {
    expect(
      resolveTurnExecutionIdentity({
        executionModel: { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
        sessionExecution,
        t,
      }),
    ).toEqual({ executorLabel: 'Claude Code', modelLabel: 'Claude Sonnet 4.6' });

    expect(
      resolveTurnExecutionIdentity({
        executionModel: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
        sessionExecution,
        t,
      }),
    ).toEqual({ executorLabel: 'Codex', modelLabel: 'GPT-5.4' });

    expect(
      resolveTurnExecutionIdentity({
        executionModel: { agentKind: 'pi', providerId: null, model: 'pi-pro-preview' },
        sessionExecution,
        t,
      }),
    ).toEqual({ executorLabel: 'Pi', modelLabel: 'Pi Pro Preview' });
  });
});

describe('buildTurnHeaderProjection and insertTurnStatusItems', () => {
  it('builds per-turn status rows preserving switched historical engines, persisted CC duration, and ACP timestamp fallback', () => {
    const items: RenderItem[] = [
      msgItem({
        clientId: 'u1',
        role: 'user',
        content: 'First CC question',
        createdAt: '2026-11-30T10:00:00.000Z',
        executionModel: {
          agentKind: 'cc',
          providerId: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
      }),
      msgItem({
        clientId: 'steer-1',
        role: 'user',
        content: 'Correction while running',
        delivery: 'steer',
        createdAt: '2026-11-30T10:00:03.000Z',
      }),
      msgItem({
        clientId: 'a1',
        role: 'assistant',
        content: 'CC answer',
        createdAt: '2026-11-30T10:00:10.000Z',
      }),
      msgItem({
        clientId: 'switch-1',
        role: 'assistant',
        content: '',
        systemCardType: 'agent-switch',
        systemCardData: { toAgentKind: 'acp' },
        createdAt: '2026-11-30T10:01:00.000Z',
      }),
      msgItem({
        clientId: 'u2',
        role: 'user',
        content: 'Second ACP question',
        createdAt: '2026-11-30T10:02:00.000Z',
        executionModel: {
          agentKind: 'acp',
          providerId: 'acp-plugin:antigravity:default',
          model: 'orchestrator-neon',
        },
      }),
      msgItem({
        clientId: 'a2',
        role: 'assistant',
        content: 'Working on it...',
        isStreaming: true,
        createdAt: '2026-11-30T10:02:04.000Z',
      }),
    ];

    const usageMap = new Map<string, TurnUsageDetails>([
      ['a1', { turnDurationMs: 128_000 } as TurnUsageDetails],
    ]);

    const projection = buildTurnHeaderProjection({
      items,
      isSessionStreaming: true,
      userTurnUsageDetailsByAssistantId: usageMap,
      sessionExecution,
      t,
    });

    expect(projection.turnStatusByUserClientId.size).toBe(2);
    expect(projection.turnStatusByUserClientId.has('steer-1')).toBe(false);

    const turn1 = projection.turnStatusByUserClientId.get('u1')!;
    expect(turn1.executorLabel).toBe('Claude Code');
    expect(turn1.modelLabel).toBe('Claude Sonnet 4.6');
    expect(turn1.isRunning).toBe(false);
    expect(turn1.persistedTurnDurationMs).toBe(128_000);

    const turn2 = projection.turnStatusByUserClientId.get('u2')!;
    expect(turn2.executorLabel).toBe('Antigravity');
    expect(turn2.modelLabel).toBe('Google AI / Orchestrator (Neon)');
    expect(turn2.isRunning).toBe(true);
    expect(turn2.isLatestTurn).toBe(true);
    expect(projection.activeRunningTurn?.userClientId).toBe('u2');
    expect(projection.activeUserRenderKey).toBe('msg-u2');

    const withRows = insertTurnStatusItems(items, projection.turnStatusByUserClientId);
    expect(withRows.map((i) => i.key)).toEqual([
      'msg-u1',
      'turn-status-u1',
      'msg-steer-1',
      'msg-a1',
      'msg-switch-1',
      'msg-u2',
      'turn-status-u2',
      'msg-a2',
    ]);
  });

  it('falls back to response item timestamps for completed historical ACP turns without turnDurationMs', () => {
    const items: RenderItem[] = [
      msgItem({
        clientId: 'u-acp',
        role: 'user',
        content: 'Run verification',
        createdAt: '2026-11-30T10:00:00.000Z',
        executionModel: {
          agentKind: 'acp',
          providerId: 'acp-plugin:antigravity:default',
          model: 'orchestrator-neon',
        },
      }),
      {
        type: 'work_group',
        key: 'work-u-acp',
        children: [],
        collapsed: true,
        live: false,
        startMs: Date.parse('2026-11-30T10:00:01.000Z'),
        endMs: Date.parse('2026-11-30T10:02:08.000Z'),
        durationMs: 42_000,
      } as unknown as RenderItem,
      msgItem({
        clientId: 'a-acp',
        role: 'assistant',
        content: 'All checks passed.',
        createdAt: '2026-11-30T10:02:08.000Z',
      }),
    ];

    const projection = buildTurnHeaderProjection({
      items,
      isSessionStreaming: false,
      userTurnUsageDetailsByAssistantId: new Map(),
      sessionExecution,
      t,
    });

    const acpTurn = projection.turnStatusByUserClientId.get('u-acp')!;
    expect(acpTurn.isRunning).toBe(false);
    expect(acpTurn.persistedTurnDurationMs).toBeNull();
    expect(acpTurn.computedSpanDurationMs).toBe(128_000);
    expect(projection.activeRunningTurn).toBeNull();
  });

  it('skips pending, synthetic, and idle-unanswered user items from turn status injection', () => {
    const items: RenderItem[] = [
      msgItem({
        clientId: 'synth-1',
        role: 'user',
        content: 'Auto trigger',
        isSyntheticTrigger: true,
        createdAt: '2026-11-30T10:00:00.000Z',
      }),
      msgItem({
        clientId: 'a-1',
        role: 'assistant',
        content: 'Handled.',
        createdAt: '2026-11-30T10:00:05.000Z',
      }),
      msgItem(
        {
          clientId: 'pending-1',
          role: 'user',
          content: 'Queued next question',
          createdAt: '2026-11-30T10:00:09.000Z',
        },
        true,
      ),
      msgItem({
        clientId: 'orphan-user',
        role: 'user',
        content: 'Stopped before reply',
        createdAt: '2026-11-30T10:00:10.000Z',
      }),
    ];

    const projection = buildTurnHeaderProjection({
      items,
      isSessionStreaming: false,
      userTurnUsageDetailsByAssistantId: new Map(),
      sessionExecution,
      t,
    });

    expect(projection.turnStatusByUserClientId.size).toBe(0);
  });
});
