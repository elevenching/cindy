import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_BOT_MAIN_CHAT_TOOL_NAMES,
  LEGACY_AGENT_BOT_THREAD_LANE_FROZEN,
  assertLegacyAgentBotThreadLaneCreationAllowed,
  isAllowedDurableDiscriminatorTools,
} from '../../../shared/agentBotMainChatTools.js';
import type { HostToolRun } from '../../local-agent/server.js';
import { AGENT_BOT_MAIN_CHAT_TOOL_SPECS, createAgentBotTurnProposalBuffer } from '../agentBotMainChatTools.js';
import { routeAgentBotInput } from '../agentBotRoutingHistory.js';
import { RebatchOwnerInputs } from '../agentBotDuplex.js';

const baseTools = {
  sessionId: 'main-chat',
  assistant: { name: 'Cindy' },
  projects: ['/repo/app'],
  tasks: [
    {
      activityId: 'goal-a',
      sessionId: 'task-1',
      title: 'Fix bug A',
      phase: 'completed',
      revision: 3,
      projectPath: '/repo/app',
      queued: 0,
      url: 'cindy://session/task-1',
    },
    {
      activityId: 'goal-paused',
      sessionId: 'task-2',
      title: 'Paused task',
      phase: 'completed',
      revision: 1,
      projectPath: '/repo/app',
      queued: 0,
      url: 'cindy://session/task-2',
    },
  ],
};

function makeBuffer(overrides: Partial<Parameters<typeof createAgentBotTurnProposalBuffer>[0]> = {}) {
  return createAgentBotTurnProposalBuffer({
    inputId: 'in-1',
    inputText: '修 bug A 并同时检查 B',
    activities: [
      { id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] },
      {
        id: 'goal-paused',
        kind: 'project',
        goal: 'Paused goal',
        status: 'settled',
        pendingInputs: [],
        followUp: { state: 'paused', anchor: 'a1', revision: 2 },
      },
    ],
    appendableGoalIds: new Set(['goal-a', 'goal-paused']),
    archivedGoals: [{ id: 'goal-old', title: 'Archived goal' }],
    messages: [{ id: 'msg-1', role: 'user', position: 0, text: '原始问题', rootIds: ['goal-a'], quotable: true }],
    attachmentIds: new Set(['att-1']),
    participantModels: ['model-a'],
    sessionTools: baseTools,
    ...overrides,
  });
}

describe('Agent Bot main-chat allowlist and freeze guard', () => {
  it('accepts zero tools or unique allowlisted atomic tools and rejects others', () => {
    expect(isAllowedDurableDiscriminatorTools([])).toBe(true);
    expect(isAllowedDurableDiscriminatorTools(AGENT_BOT_MAIN_CHAT_TOOL_SPECS)).toBe(true);
    expect(AGENT_BOT_MAIN_CHAT_TOOL_SPECS.map(tool => tool.name)).toEqual([...AGENT_BOT_MAIN_CHAT_TOOL_NAMES]);
    expect(isAllowedDurableDiscriminatorTools([{ name: 'shell' }])).toBe(false);
    expect(isAllowedDurableDiscriminatorTools([{ name: 'read_reference' }, { name: 'read_reference' }])).toBe(false);
    expect(LEGACY_AGENT_BOT_THREAD_LANE_FROZEN).toBe(true);
    expect(() => assertLegacyAgentBotThreadLaneCreationAllowed()).toThrow(/frozen/i);
  });
});

describe('createAgentBotTurnProposalBuffer', () => {
  it('reads references without staging mutations', async () => {
    const buffer = makeBuffer();
    const goal = await buffer.invoke('read_reference', { kind: 'goal', id: 'goal-a' });
    expect(goal).toMatchObject({ ok: true, data: { goal_id: 'goal-a', tasks: [{ task_id: 'task-1' }] } });
    const message = await buffer.invoke('read_reference', { kind: 'message', id: 'msg-1' });
    expect(message).toMatchObject({ ok: true, data: { message_id: 'msg-1', text: '原始问题' } });
    expect(buffer.hasProposals()).toBe(false);
  });

  it('enforces project allowlist, task ownership, pause protection, retain confirmation and idempotency', async () => {
    const buffer = makeBuffer();
    expect(await buffer.invoke('dispatch_task', { new_goal: { kind: 'project', title: 'Bad' }, project_path: '/unknown' }))
      .toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
    expect(await buffer.invoke('dispatch_task', { goal_id: 'goal-a', task_id: 'task-2' }))
      .toMatchObject({ ok: false, error_code: 'NOT_FOUND' });
    expect(await buffer.invoke('dispatch_task', { goal_id: 'goal-paused', task_id: 'task-2' }))
      .toMatchObject({ ok: false, error_code: 'PAUSED_GOAL' });
    expect(await buffer.invoke('control_goal', { action: 'closeout_only', goal_id: 'goal-a', retain: true }))
      .toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });

    const first = await buffer.invoke('dispatch_task', {
      goal_id: 'goal-a', task_id: 'task-1', delivery: 'steer', part: '修 bug A',
    });
    const dup = await buffer.invoke('dispatch_task', {
      goal_id: 'goal-a', task_id: 'task-1', delivery: 'steer', part: '修 bug A',
    });
    expect(first).toMatchObject({ ok: true, staged: true });
    expect(dup).toMatchObject({ ok: true, staged: true, duplicate: true });

    const resumed = await buffer.invoke('dispatch_task', {
      goal_id: 'goal-paused', task_id: 'task-2', resume: true, part: '检查 B',
    });
    expect(resumed).toMatchObject({ ok: true, staged: true });
    expect(buffer.compile('已分别派发。')).toMatchObject({
      reply: '已分别派发。',
      targets: [
        { activityId: 'goal-a', directSession: { sessionId: 'task-1', delivery: 'steer' }, part: '修 bug A' },
        { activityId: 'goal-paused', directSession: { sessionId: 'task-2' }, resumeFrom: { anchor: 'a1', revision: 2 }, part: '检查 B' },
      ],
    });
  });

  it('rejects mutations on locked turns and observe-only receipts', async () => {
    const locked = makeBuffer({ lockedGoalId: 'goal-a' });
    expect(await locked.invoke('dispatch_task', { goal_id: 'goal-paused', task_id: 'task-2', resume: true }))
      .toMatchObject({ ok: false, error_code: 'PERMISSION_DENIED' });
    const observe = makeBuffer({ receipt: true, observeOnly: true });
    expect(await observe.invoke('dispatch_task', { goal_id: 'goal-a' }))
      .toMatchObject({ ok: false, error_code: 'PERMISSION_DENIED' });
  });
});

describe('routeAgentBotInput with useMainChatTools', () => {
  it('answers directly from plain text with zero tool calls and zero repair', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-tools-direct-'));
    const onRepair = vi.fn();
    try {
      const route = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        useMainChatTools: true,
        onRepair,
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'u-1', text: '现在是什么状态？' },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-1',
          resumed: false,
          close: async () => {},
          async call() {
            host.emit({ type: 'text', data: 'Bug A 已完成，暂无阻塞。' });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
      expect(route).toEqual({ targets: [], moveInputIds: [], reply: 'Bug A 已完成，暂无阻塞。' });
      expect(onRepair).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('commits multiple concurrent buffered tool calls atomically on turn completion', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-tools-multi-'));
    const onRepair = vi.fn();
    try {
      const route = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        useMainChatTools: true,
        onRepair,
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'u-2', text: '继续修 bug A 并另查文档' },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-2',
          resumed: false,
          close: async () => {},
          async call() {
            const [r1, r2, r3] = await Promise.all([
              host.invoke('manage_goal', { action: 'update', goal_id: 'goal-a', title: 'Fix bug A v2', description: 'Updated scope' }),
              host.invoke('dispatch_task', { goal_id: 'goal-a', task_id: 'task-1', part: '继续修 bug A' }),
              host.invoke('dispatch_task', { new_goal: { kind: 'question', title: 'Check docs' }, project_path: null, part: '另查文档' }),
            ]);
            expect(r1).toMatchObject({ ok: true, staged: true });
            expect(r2).toMatchObject({ ok: true, staged: true });
            expect(r3).toMatchObject({ ok: true, staged: true });
            host.emit({ type: 'text', data: '已安排继续修复并另开文档查询。' });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
      expect(route).toMatchObject({
        reply: '已安排继续修复并另开文档查询。',
        targets: [
          { activityId: 'goal-a', directSession: { sessionId: 'task-1' }, goalUpdate: { title: 'Fix bug A v2', description: 'Updated scope' } },
          { new: { kind: 'question', goal: 'Check docs' }, directSession: { projectPath: null } },
        ],
      });
      expect(onRepair).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('discards buffered proposals when interrupted by rebatch', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-tools-rebatch-'));
    try {
      let triggerSteer!: () => void;
      await expect(routeAgentBotInput({
        directory,
        scope: ['main', 'bot'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        useMainChatTools: true,
        onDecision: steer => {
          triggerSteer = steer;
          return () => {};
        },
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'u-3', text: '继续修 bug A' },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-3',
          resumed: false,
          close: async () => {},
          async call(method) {
            if (method === 'send') {
              await host.invoke('dispatch_task', { goal_id: 'goal-a', task_id: 'task-1' });
              triggerSteer();
              host.emit({ type: 'turn_end', data: { status: 'completed' } });
            }
          },
        }),
      })).rejects.toBeInstanceOf(RebatchOwnerInputs);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('unwraps JSON reply envelopes and drops empty/invalid JSON envelopes when compiling tool replies', async () => {
    const buffer = createAgentBotTurnProposalBuffer({
      inputId: 'u-4',
      inputText: '收尾归档',
      activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
      appendableGoalIds: new Set(['goal-a']),
      sessionTools: baseTools,
    });
    expect(await buffer.invoke('control_goal', { action: 'closeout', goal_id: 'goal-a', mode: 'now' }))
      .toMatchObject({ ok: true, staged: true });
    expect(buffer.compile('{"reply":"已对你引用的目标发起收尾归档。","targets":[]}'))
      .toMatchObject({ reply: '已对你引用的目标发起收尾归档。' });
    expect(buffer.compile('```json\n{"reply":"已发起。","targets":[]}\n```'))
      .toMatchObject({ reply: '已发起。' });
    expect(buffer.compile('{"targets":[]}')).not.toHaveProperty('reply');
    expect(buffer.compile('{"reply":')).not.toHaveProperty('reply');
    expect(buffer.compile('普通文本说明，内含 {"a":1}。'))
      .toMatchObject({ reply: '普通文本说明，内含 {"a":1}。' });
  });
});
