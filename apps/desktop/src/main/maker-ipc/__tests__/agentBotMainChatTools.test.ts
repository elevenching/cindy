import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES,
  AGENT_BOT_MAIN_CHAT_READ_TOOL_NAMES,
  AGENT_BOT_MAIN_CHAT_TOOL_NAMES,
  LEGACY_AGENT_BOT_THREAD_LANE_FROZEN,
  assertLegacyAgentBotThreadLaneCreationAllowed,
  isAllowedDurableDiscriminatorTools,
} from '../../../shared/agentBotMainChatTools.js';
import type { HostToolRun } from '../../local-agent/server.js';
import {
  AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS,
  AGENT_BOT_MAIN_CHAT_TOOL_SPECS,
  createAgentBotTurnProposalBuffer,
  evaluateEmbeddedAgentBotActions,
  formatAgentBotActionFailureLine,
  splitEmbeddedAgentBotActions,
} from '../agentBotMainChatTools.js';
import {
  createDirectReplyPreview,
  mainChatNotice,
  directToolInstructions,
} from '../agentBotDirect.js';
import { createAgentBotDuplex, RebatchOwnerInputs, type AgentBotDuplexPorts } from '../agentBotDuplex.js';
import { agentBotPreparation, routeAgentBotInput } from '../agentBotRoutingHistory.js';
import { directContinuationText, resolveAgentBotTargetText } from '../agentBotLedger.js';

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
    expect(isAllowedDurableDiscriminatorTools(AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS)).toBe(true);
    expect(AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS.map(tool => tool.name)).toEqual([...AGENT_BOT_MAIN_CHAT_READ_TOOL_NAMES]);
    expect(AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS.map(tool => tool.name)).toEqual(['read_reference', 'search_reference']);
    expect(AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES).toEqual([
      'manage_goal',
      'dispatch_task',
      'control_goal',
      'open_task',
      'submit_follow_ups',
    ]);
    expect(AGENT_BOT_MAIN_CHAT_TOOL_SPECS.map(tool => tool.name)).toEqual([...AGENT_BOT_MAIN_CHAT_TOOL_NAMES]);
    expect(isAllowedDurableDiscriminatorTools([{ name: 'shell' }])).toBe(false);
    expect(isAllowedDurableDiscriminatorTools([{ name: 'read_reference' }, { name: 'read_reference' }])).toBe(false);
    expect(LEGACY_AGENT_BOT_THREAD_LANE_FROZEN).toBe(true);
    expect(() => assertLegacyAgentBotThreadLaneCreationAllowed()).toThrow(/frozen/i);
  });
});

it('keeps the answer and any rejected actions in one notice without repeating the clarification', () => {
  expect(mainChatNotice('已收到', [undefined, '未派发：目标已归档', ' 已收到 '])).toBe('已收到\n\n未派发：目标已归档');
  expect(mainChatNotice(undefined, ['需要确认'])).toBe('需要确认');
});

describe('createAgentBotTurnProposalBuffer', () => {
  it('finds visible history and archived goals without creating any write proposal', async () => {
    const lookupMessages = vi.fn(async () => [{ message_id: 'm-old', role: 'assistant', text: '旧答复', created_at: 30, goal_ids: [] }]);
    const buffer = makeBuffer({ lookupMessages });
    expect(await buffer.invoke('search_reference', { query: 'ARCHIVED' })).toMatchObject({
      ok: true, data: { goals: [{ goal_id: 'goal-old', archived: true }], messages: [{ message_id: 'm-old' }] },
    });
    expect(await buffer.invoke('read_reference', { kind: 'message', id: 'm-old' })).toMatchObject({
      ok: true, data: { text: '旧答复', quotable: false },
    });
    expect(await buffer.invoke('search_reference', { query: '  ' })).toMatchObject({ ok: false });
    expect(await makeBuffer({ receipt: true, lookupMessages }).invoke('search_reference', { query: 'old' })).toMatchObject({ ok: false });
    expect(lookupMessages).toHaveBeenCalledTimes(2);
    expect(buffer.hasProposals()).toBe(false);
  });

  it('reads references without staging mutations', async () => {
    const buffer = makeBuffer();
    const goal = await buffer.invoke('read_reference', { kind: 'goal', id: 'goal-a' });
    expect(goal).toMatchObject({ ok: true, data: { goal_id: 'goal-a', tasks: [{ task_id: 'task-1' }] } });
    const message = await buffer.invoke('read_reference', { kind: 'message', id: 'msg-1' });
    expect(message).toMatchObject({ ok: true, data: { message_id: 'msg-1', text: '原始问题' } });
    expect(buffer.hasProposals()).toBe(false);
  });

  it('keeps a delivered investigation as the goal for a separate repair task and uses archived work only as context', async () => {
    const buffer = makeBuffer({
      inputText: '修复同一需求的订单卡片最高价跳变',
      activities: [{ id: 'goal-a', kind: 'question', goal: '核查暗拍最高报价', status: 'settled', pendingInputs: [] }],
      appendableGoalIds: new Set(['goal-a']),
    });
    expect(await buffer.invoke('dispatch_task', { goal_id: 'goal-old', project_path: '/repo/app' }))
      .toMatchObject({ ok: false });
    expect(await buffer.invoke('dispatch_task', {
      goal_id: 'goal-a', project_path: '/repo/app', context_goal_ids: ['goal-old'],
    })).toMatchObject({ ok: true });
    expect(buffer.compile('我会修复。')).toMatchObject({
      targets: [{ activityId: 'goal-a', directSession: { projectPath: '/repo/app' } }],
    });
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

  it('rejects raw JSON reply envelopes instead of silently unwrapping them when compiling tool replies', async () => {
    const buffer = createAgentBotTurnProposalBuffer({
      inputId: 'u-4',
      inputText: '收尾归档',
      activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
      appendableGoalIds: new Set(['goal-a']),
      sessionTools: baseTools,
    });
    expect(await buffer.invoke('control_goal', { action: 'closeout', goal_id: 'goal-a', mode: 'now' }))
      .toMatchObject({ ok: true, staged: true });
    expect(buffer.compile('已对你引用的目标发起收尾归档。'))
      .toMatchObject({ reply: '已对你引用的目标发起收尾归档。' });
    expect(buffer.compile('{"reply":"已对你引用的目标发起收尾归档。","targets":[]}')).not.toHaveProperty('reply');
    expect(buffer.compile('```json\n{"reply":"已发起。","targets":[]}\n```')).not.toHaveProperty('reply');
    expect(buffer.compile('{"targets":[]}')).not.toHaveProperty('reply');
    expect(buffer.compile('{"reply":')).not.toHaveProperty('reply');
    expect(buffer.compile('普通文本说明，内含 {"a":1}。'))
      .toMatchObject({ reply: '普通文本说明，内含 {"a":1}。' });
  });

  it('lets model-decided closeout actions proceed for any wording while keeping parameter and state guards', async () => {
    for (const inputText of [
      '检查一下，没问题就收尾',
      '如果工作树干净就收尾归档',
      '这个目标可以收尾吗？',
      '先不要收尾',
      '按你推荐方案优化并收尾',
    ]) {
      const conditional = makeBuffer({ inputText });
      expect(await conditional.invoke('dispatch_task', {
        goal_id: 'goal-a', task_id: 'task-1', after_delivery: 'closeout',
      })).toMatchObject({ ok: true, staged: true });
      expect(await conditional.invoke('dispatch_task', {
        goal_id: 'goal-a', task_id: 'task-1', after_delivery: 'closeout_and_archive',
      })).toMatchObject({ ok: true, staged: true });
      expect(await conditional.invoke('control_goal', {
        action: 'closeout', goal_id: 'goal-a', mode: 'now',
      })).toMatchObject({ ok: true, staged: true });
    }
    const buffer = makeBuffer({ inputText: '检查一下，没问题就收尾' });
    expect(await buffer.invoke('control_goal', {
      action: 'closeout', goal_id: 'goal-a',
    })).toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
    expect(await buffer.invoke('control_goal', {
      action: 'cancel', goal_id: 'goal-a', mode: 'later',
    })).toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
    expect(await buffer.invoke('control_goal', {
      action: 'closeout', goal_id: 'goal-missing', mode: 'now',
    })).toMatchObject({ ok: false, error_code: 'NOT_FOUND' });
    expect(await buffer.invoke('dispatch_task', {
      goal_id: 'goal-a', task_id: 'task-1',
    })).toMatchObject({ ok: true, staged: true });
    expect(buffer.compile('已按你的条件发起收尾前检查。')).toMatchObject({
      targets: [{ activityId: 'goal-a', directSession: { sessionId: 'task-1' } }],
    });
    const compiled = buffer.compile('ok');
    expect('targets' in compiled && compiled.targets[0]).not.toHaveProperty('afterDelivery');
  });

  it('stops at the requested outcome while enabling review and leaving the workspace available', async () => {
    const buffer = makeBuffer({ inputText: '实现修改给我看' });
    expect(await buffer.invoke('dispatch_task', {
      goal_id: 'goal-a', task_id: 'task-1', after_delivery: 'report',
    })).toMatchObject({ ok: true });
    expect(buffer.compile('核实后汇报')).toMatchObject({
      targets: [{ activityId: 'goal-a', afterDelivery: 'deliver', retainAfterReport: true }],
    });
  });

  it('propagates an explicit retention request without an automatic closeout', async () => {
    const buffer = makeBuffer({ inputText: '完成后先保留，等我确认' });
    expect(await buffer.invoke('dispatch_task', {
      goal_id: 'goal-a', task_id: 'task-1', after_delivery: 'keep_open',
    })).toMatchObject({ ok: true });
    expect(buffer.compile('保留目标')).toMatchObject({ targets: [{ activityId: 'goal-a', keepOpen: true }] });
  });

  it('stages a repair dispatch with after-delivery closeout before any closeout intent', async () => {
    const buffer = makeBuffer({ inputText: '按你推荐方案优化并收尾' });
    expect(await buffer.invoke('dispatch_task', {
      goal_id: 'goal-a', task_id: 'task-1',
      instruction: '按推荐方案优化并修复排查发现的问题', after_delivery: 'closeout',
    })).toMatchObject({ ok: true, staged: true });
    const compiled = buffer.compile('我会先推进修复，交付完成后再收尾。');
    expect(compiled).toEqual({
      reply: '我会先推进修复，交付完成后再收尾。',
      targets: [{
        activityId: 'goal-a',
        directSession: { sessionId: 'task-1' },
        instruction: '按推荐方案优化并修复排查发现的问题',
        afterDelivery: 'closeout',
      }],
      moveInputIds: [],
    });
  });

  it('allows explicit single-goal closeout and archive via control_goal', async () => {
    const buffer = makeBuffer({ inputText: '收尾归档' });
    expect(await buffer.invoke('control_goal', {
      action: 'closeout', goal_id: 'goal-a', mode: 'now',
    })).toMatchObject({ ok: true, staged: true });
    expect(buffer.compile('已对你引用的目标发起收尾归档。')).toEqual({
      reply: '已对你引用的目标发起收尾归档。',
      targets: [{ activityId: 'goal-a', intent: 'closeout', mode: 'now' }],
      moveInputIds: [],
    });
  });

  it('keeps main-chat instructions strictly free of legacy JSON-only directives', () => {
    expect(directToolInstructions).not.toContain('Return minified JSON only');
    expect(directToolInstructions).not.toContain('No tool loops');
    expect(directToolInstructions).not.toContain('max 600 chars');
    expect(directToolInstructions).not.toContain('send_to_session');
    expect(directToolInstructions).not.toContain('goalUpdate');
    expect(directToolInstructions).not.toContain('Private goal_review');
    expect(directToolInstructions).toContain('dispatch_task');
    expect(directToolInstructions).toContain('control_goal');
    expect(directToolInstructions).toContain('cindy-actions');
    expect(directToolInstructions).toContain('read_reference');
    expect(directToolInstructions).toContain('open a new execution session under that goal');
    expect(directToolInstructions).toContain('Choose goal before task');
    expect(directToolInstructions).toContain('even delivered) for the same requirement and delivery cycle');
    expect(directToolInstructions).toContain('Project, field or object alone never proves a match');
    expect(directToolInstructions).toContain('distinct need, cross-requirement release, explicit goal split or no match');
    expect(directToolInstructions).toContain('omitting task_id');
    expect(directToolInstructions).toContain('mode:"now"');
    expect(directToolInstructions).not.toContain('conditional closeout');
    expect(directToolInstructions).toContain('including conditional phrasing');
    expect(directToolInstructions).toContain('follow_ups');
    expect(directToolInstructions).toContain('manage_goal');
    expect(directToolInstructions).toContain('open_task');
    expect(directToolInstructions).toContain('search_reference');
    expect(directToolInstructions).toContain('When eventRules specifies an internal event contract');
    expect(directToolInstructions).toContain('Make replies self-contained and proportional to complexity.');
    expect(directToolInstructions).toContain('Indexes persist until replaced/removed:');
    const dispatchSpec = AGENT_BOT_MAIN_CHAT_TOOL_SPECS.find(spec => spec.name === 'dispatch_task');
    const dispatchProps = (dispatchSpec?.parameters as { properties?: Record<string, { description?: string }> }).properties;
    expect(dispatchProps?.task_id?.description).toContain('omit when opening a new independent execution session under goal_id');
    expect(dispatchProps?.project_path?.description).toContain('new independent session under goal_id when task_id is omitted');
    expect(dispatchProps?.after_delivery?.description).toContain('including conditional phrasing');
  });

  it('returns long plain text without repair and repairs raw JSON envelopes instead of silently unwrapping', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-tools-long-'));
    const longExplanation = '出现两条回复是因为旧协议同时要求 JSON 和工具模式，导致失败通知把上一条交付原文再次拼接。规则需要拆分提示词并放开纯答复长度限制。'.repeat(12);
    const question = '请完整复述上次报告里提到的重复回复原因和建议。';
    try {
      const onRepairPlain = vi.fn();
      const plainRoute = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'long', 'plain'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        onRepair: onRepairPlain,
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'u-long-plain', text: question },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-long-plain',
          resumed: false,
          close: async () => {},
          async call() {
            host.emit({ type: 'text', data: longExplanation });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
      expect(plainRoute).toEqual({ targets: [], moveInputIds: [], reply: longExplanation });
      expect(onRepairPlain).not.toHaveBeenCalled();

      const onRepairJson = vi.fn();
      let calls = 0;
      const repairedRoute = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'long', 'json'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        onRepair: onRepairJson,
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'u-long-json', text: question },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-long-json',
          resumed: calls > 0,
          close: async () => {},
          async call() {
            calls += 1;
            host.emit({ type: 'text', data: calls === 1 ? JSON.stringify({ reply: longExplanation, targets: [] }) : longExplanation });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
      expect(repairedRoute).toEqual({ targets: [], moveInputIds: [], reply: longExplanation });
      expect(onRepairJson).toHaveBeenCalledTimes(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('still validates non-empty targets and action envelopes instead of bypassing authorization', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-tools-no-bypass-'));
    const onDecisionFailure = vi.fn();
    try {
      await expect(routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'no-bypass'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        onDecisionFailure,
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'u-nb-1', text: '看看这个目标' },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-nb-1',
          resumed: false,
          close: async () => {},
          async call() {
            host.emit({
              type: 'text',
              data: JSON.stringify({
                reply: '已执行。',
                targets: [{ activityId: 'goal-a', intent: 'closeout' }],
              }),
            });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      })).rejects.toThrow();
      expect(onDecisionFailure).toHaveBeenCalled();
      expect(onDecisionFailure.mock.calls[0]?.[0]).toMatchObject({
        reason: 'format',
        stage: 'repair',
        errorKind: 'json_syntax',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('clears pending across alternating direct replies, unwrapped JSON envelopes, and tool calls so resume persists without priorInputOutcomeUnknown', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-tools-pending-'));
    const payloads: string[] = [];
    const resumedFlags: boolean[] = [];
    const instructionsSeen: (string | undefined)[] = [];
    let turn = 0;
    const longReply = '详细解释：'.padEnd(750, '内容');
    try {
      const callTurn = (clientId: string, text: string) => routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'pending'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId, text },
        open: async (durable, host: HostToolRun) => {
          instructionsSeen.push(durable.instructions);
          resumedFlags.push(Boolean(durable.resume));
          return {
            id: 'router-pending',
            resumed: Boolean(durable.resume),
            close: async () => {},
            async call(_method, params) {
              payloads.push((params.parts as { text: string }[])[0]!.text);
              turn++;
              if (turn === 1) {
                host.emit({ type: 'text', data: longReply });
              } else if (turn === 2) {
                await host.invoke('dispatch_task', { goal_id: 'goal-a', task_id: 'task-1' });
                host.emit({ type: 'text', data: longReply });
              } else {
                host.emit({ type: 'text', data: longReply });
              }
              host.emit({ type: 'turn_end', data: { status: 'completed' } });
            },
          };
        },
      });

      const r1 = await callTurn('t-1', '先解释一下');
      expect(r1).toEqual({ targets: [], moveInputIds: [], reply: longReply });
      const r2 = await callTurn('t-2', '一边解释一边继续修 bug A');
      expect(r2).toMatchObject({
        reply: longReply,
        targets: [{ activityId: 'goal-a', directSession: { sessionId: 'task-1' } }],
      });
      const r3 = await callTurn('t-3', '再解释一次');
      expect(r3).toEqual({ targets: [], moveInputIds: [], reply: longReply });

      expect(resumedFlags).toEqual([false, true, true]);
      for (const payload of payloads) {
        expect(JSON.parse(payload)).not.toHaveProperty('priorInputOutcomeUnknown');
      }
      for (const inst of instructionsSeen) {
        expect(inst).toBe(directToolInstructions);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('guides tool-mode format repair toward plain Markdown or tools without saying Fix the JSON', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-tools-repair-prompt-'));
    const repairPayloads: string[] = [];
    let attempt = 0;
    try {
      const route = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'repair-prompt'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'u-rep-1', text: '解释一下' },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-rep-1',
          resumed: attempt > 0,
          close: async () => {},
          async call(_method, params) {
            const text = (params.parts as { text: string }[])[0]!.text;
            attempt++;
            if (attempt === 1) {
              host.emit({ type: 'text', data: '{"reply":"半截输出' });
            } else {
              repairPayloads.push(text);
              host.emit({ type: 'text', data: '直接用自然语言完整回复你。' });
            }
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
      expect(route).toEqual({ targets: [], moveInputIds: [], reply: '直接用自然语言完整回复你。' });
      const repair = JSON.parse(repairPayloads[0]!).repair as string;
      expect(repair).not.toContain('Fix the JSON');
      expect(repair).toContain('natural Markdown text');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rotates stale main-chat-tools-v1 checkpoints when routingInstructionHash changes', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-tools-hash-refresh-'));
    const { readdir, writeFile } = await import('node:fs/promises');
    const seenResumes: (string | undefined)[] = [];
    const seenInstructions: (string | undefined)[] = [];
    try {
      const open = async (durable: { resume?: string; instructions?: string }, host: HostToolRun) => {
        seenResumes.push(durable.resume);
        seenInstructions.push(durable.instructions);
        return {
          id: 'router-fresh',
          resumed: Boolean(durable.resume),
          close: async () => {},
          async call() {
            host.emit({ type: 'text', data: '新会话回答。' });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        };
      };
      await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'hash'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        activities: [],
        input: { clientId: 'h-1', text: 'hello' },
        open,
      });
      const files = await readdir(directory);
      expect(files.length).toBe(1);
      const cpPath = path.join(directory, files[0]!);
      const { readFile } = await import('node:fs/promises');
      const cp = JSON.parse(await readFile(cpPath, 'utf8'));
      await writeFile(cpPath, JSON.stringify({ ...cp, instructionHash: 'stale-v1-hash', resume: 'old-json-polluted' }));
      await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'hash'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        activities: [],
        input: { clientId: 'h-2', text: 'hello again' },
        open,
      });
      expect(seenResumes).toEqual([undefined, undefined]);
      expect(seenInstructions).toEqual([directToolInstructions, directToolInstructions]);
      expect(await agentBotPreparation(directory, ['main', 'bot', 'hash'], undefined as never))
        .toMatchObject({ resume: 'router-fresh', instructions: directToolInstructions });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('single-turn embedded cindy-actions protocol', () => {
  it('streams natural Markdown immediately while hiding partial or complete cindy-actions blocks', () => {
    const updates: (string | undefined)[] = [];
    const preview = createDirectReplyPreview(
      ['u-stream'],
      (_id, text) => updates.push(text),
    );
    preview.update('我已安排继续修复');
    preview.update('我已安排继续修复。\n\n```cind');
    preview.update('我已安排继续修复。\n\n```cindy-actions\n{"actions":[{"tool":"dispatch_task"');
    preview.update('我已安排继续修复。\n\n```cindy-actions\n{"actions":[]}\n```');
    expect(updates).toEqual([
      '我已安排继续修复',
      '我已安排继续修复。',
      '我已安排继续修复。',
      '我已安排继续修复。',
    ]);
    preview.clear([{ targets: [], moveInputIds: [], reply: '我已安排继续修复。' }]);
    expect(updates.at(-1)).toBe('我已安排继续修复。');
  });

  it('executes single-turn write actions in one model call with zero MCP write tool round-trips', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-single-turn-write-'));
    const onRepair = vi.fn();
    const open = vi.fn(async (_durable: unknown, host: HostToolRun) => ({
      id: 'router-single-1',
      resumed: false,
      close: async () => {},
      async call() {
        host.emit({ type: 'text', data: '我已安排继续修 bug A 并另开文档查询。\n\n```cindy-actions\n' + JSON.stringify({
          actions: [
            { tool: 'manage_goal', action: 'update', goal_id: 'goal-a', title: 'Fix bug A v2', description: 'Updated' },
            { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-1', part: '修 bug A' },
            { tool: 'dispatch_task', new_goal: { kind: 'question', title: 'Check B' }, project_path: null, part: '同时检查 B' },
          ],
        }) + '\n```' });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    }));
    const previews: (string | undefined)[] = [];
    try {
      const route = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'single-write'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        onRepair,
        previewReply: (_id, text) => previews.push(text),
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'st-1', text: '修 bug A 并同时检查 B' },
        open,
      });
      expect(open).toHaveBeenCalledTimes(1);
      expect(onRepair).not.toHaveBeenCalled();
      expect(previews[0]).toBe('我已安排继续修 bug A 并另开文档查询。');
      expect(route).toMatchObject({
        reply: '我已安排继续修 bug A 并另开文档查询。',
        targets: [
          { activityId: 'goal-a', directSession: { sessionId: 'task-1' }, goalUpdate: { title: 'Fix bug A v2', description: 'Updated' } },
          { new: { kind: 'question', goal: 'Check B' }, directSession: { projectPath: null } },
        ],
      });
      expect('actionFailures' in route && route.actionFailures).toBeFalsy();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves reply and reports actionFailures without retry on validation errors or malformed fences', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-single-turn-fail-'));
    const onRepair = vi.fn();
    let idx = 0;
    const responses = [
      '先回复你的问题，我尝试安排任务。\n\n```cindy-actions\n' + JSON.stringify({
        actions: [
          { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-1', part: '修 bug A', constraints: ['不存在的约束'] },
          { tool: 'dispatch_task', goal_id: 'goal-paused', task_id: 'task-2', part: '检查 B' },
          { tool: 'dispatch_task', new_goal: { kind: 'question', title: 'Check B' }, project_path: null, part: '检查 B' },
        ],
      }) + '\n```',
      '已收到你的说明。\n\n```cindy-actions\n{"actions":[broken',
    ];
    const open = vi.fn(async (_durable: unknown, host: HostToolRun) => ({
      id: `router-fail-${idx}`,
      resumed: false,
      close: async () => {},
      async call() {
        host.emit({ type: 'text', data: responses[idx++]! });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    }));
    try {
      const r1 = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'fail-1'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        onRepair,
        activities: [
          { id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] },
          { id: 'goal-paused', kind: 'project', goal: 'Paused goal', status: 'settled', pendingInputs: [],
            followUp: { state: 'paused', anchor: 'a1', revision: 2 } },
        ],
        input: { clientId: 'sf-1', text: '修 bug A 并检查 B' },
        open,
      });
      expect(open).toHaveBeenCalledTimes(1);
      expect(onRepair).not.toHaveBeenCalled();
      expect(r1).toMatchObject({
        reply: '先回复你的问题，我尝试安排任务。',
        targets: [{ new: { kind: 'question', goal: 'Check B' }, directSession: { projectPath: null } }],
        actionFailures: [
          { tool: 'dispatch_task', goalId: 'goal-a', errorCode: 'INVALID_ARGS' },
          { tool: 'dispatch_task', goalId: 'goal-paused', errorCode: 'PAUSED_GOAL' },
        ],
      });

      const r2 = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'fail-2'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        onRepair,
        activities: [],
        input: { clientId: 'sf-2', text: '继续' },
        open,
      });
      expect(open).toHaveBeenCalledTimes(2);
      expect(onRepair).not.toHaveBeenCalled();
      expect(r2).toMatchObject({
        reply: '已收到你的说明。',
        targets: [],
        actionFailures: [{ tool: 'actions', errorCode: 'INVALID_ARGS' }],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects read_reference inside cindy-actions and keeps valid closeout actions staged', async () => {
    const buffer = makeBuffer({ inputText: '先不要关闭目标' });
    const output = '我先说明验证需求，暂不关闭。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'read_reference', kind: 'goal', id: 'goal-a' },
        { tool: 'control_goal', action: 'closeout', goal_id: 'goal-a', mode: 'now' },
        { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-1', instruction: '关闭目标', attachment_ids: [], after_delivery: 'closeout' },
        { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-1', instruction: '关闭目标', attachment_ids: ['att-stale'] },
      ],
    }) + '\n```';
    const result = await evaluateEmbeddedAgentBotActions(output, buffer);
    expect(result.hasActionsFence).toBe(true);
    expect(result.replyText).toBe('我先说明验证需求，暂不关闭。');
    expect(result.failures).toMatchObject([
      { tool: 'read_reference', errorCode: 'TOOL_UNAVAILABLE' },
      { tool: 'dispatch_task', goalId: 'goal-a', errorCode: 'INVALID_ARGS' },
    ]);
    expect(result.route).toMatchObject({
      reply: '我先说明验证需求，暂不关闭。',
      targets: [
        { activityId: 'goal-a', intent: 'closeout', mode: 'now' },
        { activityId: 'goal-a', directSession: { sessionId: 'task-1' }, afterDelivery: 'closeout' },
      ],
    });
    expect(splitEmbeddedAgentBotActions('普通回答').hasActionsFence).toBe(false);
  });

  it('distinguishes unknown goal_id (NOT_FOUND) from non-appendable goals (CONFLICT) and formats localized failure lines', async () => {
    const buffer = makeBuffer({
      inputText: '继续修这个问题',
      attachmentIds: new Set(),
      activities: [
        { id: 'activity-8a558aea2dc122d3cce3bc873c4276a58a1f17f4', kind: 'project', goal: 'Fix', status: 'settled', pendingInputs: [] },
        { id: 'goal-closing', kind: 'project', goal: 'Closing', status: 'settled', pendingInputs: [], closeoutInProgress: true },
      ],
      appendableGoalIds: new Set(['activity-8a558aea2dc122d3cce3bc873c4276a58a1f17f4']),
    });
    const output = '处理中。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'dispatch_task', goal_id: 'activity-8a558aea-2dc122d3cce3bc873c4276a58a1f17f4', project_path: '/repo/app', instruction: '继续修这个问题' },
        { tool: 'dispatch_task', goal_id: 'goal-closing', project_path: '/repo/app', instruction: '继续修这个问题' },
        { tool: 'control_goal', action: 'closeout', goal_id: 'activity-missing', mode: 'now' },
        { tool: 'control_goal', action: 'closeout', goal_id: 'goal-closing', mode: 'now' },
      ],
    }) + '\n```';
    const result = await evaluateEmbeddedAgentBotActions(output, buffer);
    expect(result.failures).toMatchObject([
      { tool: 'dispatch_task', goalId: 'activity-8a558aea-2dc122d3cce3bc873c4276a58a1f17f4', errorCode: 'NOT_FOUND' },
      { tool: 'dispatch_task', goalId: 'goal-closing', errorCode: 'CONFLICT' },
      { tool: 'control_goal', goalId: 'activity-missing', errorCode: 'NOT_FOUND' },
      { tool: 'control_goal', goalId: 'goal-closing', errorCode: 'CONFLICT' },
    ]);
    expect(result.failures[0]!.reason).toContain('Unknown goal_id: activity-8a558aea-2dc122d3cce3bc873c4276a58a1f17f4');
    expect(result.failures[1]!.reason).toBe('Goal is unavailable or currently closing out.');

    const dict: Record<string, string> = {
      'bots.activity.actionFailure.tools.dispatch_task': '任务派发',
      'bots.activity.actionFailure.reasons.goalNotFound': '未找到对应目标，可能是目标编号有误；请重试或让我新建目标',
      'bots.activity.actionFailure.reasons.goalUnavailable': '目标当前不可用或正在收尾中，暂无法继续操作',
      'bots.activity.actionFailure.codes.INVALID_ARGS': '动作参数不完整或不符合要求，未能执行',
    };
    const t = (key: string) => dict[key] ?? key;
    expect(formatAgentBotActionFailureLine(result.failures[0]!, t))
      .toBe('- 任务派发 · 未找到对应目标，可能是目标编号有误；请重试或让我新建目标');
    expect(formatAgentBotActionFailureLine(result.failures[1]!, t))
      .toBe('- 任务派发 · 目标当前不可用或正在收尾中，暂无法继续操作');
    expect(formatAgentBotActionFailureLine(
      { tool: 'dispatch_task', errorCode: 'INVALID_ARGS', reason: 'Raw internal validation detail.' },
      t,
    )).toBe('- 任务派发 · 动作参数不完整或不符合要求，未能执行：Raw internal validation detail.');
    expect(formatAgentBotActionFailureLine(
      { tool: 'dispatch_task', errorCode: 'UNKNOWN_CODE', reason: 'Custom fallback reason' },
      t,
    )).toBe('- 任务派发 · Custom fallback reason');
  });

  it('folds non-verbatim constraints into a new-goal instruction instead of dropping the dispatch', async () => {
    const buffer = makeBuffer({ inputText: '只读排查一下这个问题。', attachmentIds: new Set() });
    const output = '已安排只读排查。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [{
        tool: 'dispatch_task',
        new_goal: { kind: 'question', title: '只读排查' },
        project_path: null,
        instruction: '排查问题并给出根因',
        constraints: ['全程只读，不修改代码', '不要重发动作'],
      }],
    }) + '\n```';
    const result = await evaluateEmbeddedAgentBotActions(output, buffer);
    expect(result.failures).toEqual([]);
    expect(result.route).toMatchObject({
      reply: '已安排只读排查。',
      targets: [{
        new: { kind: 'question', goal: '只读排查' },
        instruction: '排查问题并给出根因\n\n全程只读，不修改代码\n\n不要重发动作',
        directSession: { projectPath: null },
      }],
    });
    expect(result.route && 'targets' in result.route ? result.route.targets[0]?.context : undefined).toBeUndefined();
  });

  it('keeps read_reference available via MCP tool loop when the model genuinely needs lookup', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-read-ref-'));
    try {
      const route = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'read-ref'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        messages: [{ id: 'msg-1', role: 'user', position: 0, text: '原始问题内容', rootIds: ['goal-a'], quotable: true }],
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'rr-1', text: '之前我问了什么？' },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-rr',
          resumed: false,
          close: async () => {},
          async call() {
            const lookup = await host.invoke('read_reference', { kind: 'message', id: 'msg-1' });
            expect(lookup).toMatchObject({ ok: true, data: { message_id: 'msg-1', text: '原始问题内容' } });
            host.emit({ type: 'text', data: '你之前问的是：原始问题内容。' });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
      expect(route).toEqual({ targets: [], moveInputIds: [], reply: '你之前问的是：原始问题内容。' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps reply visible and delivers failure notice when control authorization rejects in duplex routing', async () => {
    const duplex = createAgentBotDuplex(0);
    const notices: unknown[] = [];
    const ports: AgentBotDuplexPorts = {
      sessionId: 'lead',
      receive: async () => 'accepted',
      waitUntilReady: async () => {},
      decide: async () => ({
        targets: [{ activityId: 'goal-a', intent: 'closeout', mode: 'now' }],
        moveInputIds: [],
        reply: '收到，我会核验并处理收尾。',
      }),
      authorize: async () => [],
      notice: async (_input, notice) => { notices.push(notice); },
      skip: async () => {},
      bind: async () => {},
      run: async () => '',
      publish: async () => ({ published: true, delegated: false, delivered: false }),
      settle: async () => {},
      warn: () => {},
    };
    await duplex.submit({ clientId: 'u-auth-1', text: '收尾归档' }, ports);
    await vi.waitFor(() => {
      expect(notices.length).toBeGreaterThan(0);
    });
    expect(notices[0]).toMatchObject({
      reply: '收到，我会核验并处理收尾。',
      issue: 'scope',
    });
  });

  it('recognizes embedded control_goal in single-turn lifecycle check without retrying', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-single-closeout-'));
    const open = vi.fn(async (_durable: unknown, host: HostToolRun) => ({
      id: 'router-single-closeout',
      resumed: false,
      close: async () => {},
      async call() {
        host.emit({
          type: 'text',
          data: '已发起收尾归档。\n\n```cindy-actions\n' + JSON.stringify({
            actions: [{ tool: 'control_goal', action: 'closeout', goal_id: 'goal-a', mode: 'now' }],
          }) + '\n```',
        });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    }));
    try {
      const route = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'single-closeout'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        quotedActivityId: 'goal-a',
        quotedMessage: { id: 'q-1', text: '完成', sourceActivityId: 'goal-a', sourceActivityState: 'open' },
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'sc-1', text: '收尾归档', replyToClientId: 'q-1' },
        open,
      });
      expect(open).toHaveBeenCalledTimes(1);
      expect(route).toEqual({
        reply: '已发起收尾归档。',
        targets: [{ activityId: 'goal-a', intent: 'closeout', mode: 'now' }],
        moveInputIds: [],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('requires explicit ownership even for a question and never silently falls back to the Bot workspace', async () => {
    const buffer = makeBuffer({ inputText: '评估这个项目的方案' });
    const new_goal = { kind: 'question', title: '评估方案' };
    for (const args of [{ new_goal }, { new_goal, project_path: '/unknown' }]) {
      expect(await buffer.invoke('dispatch_task', args)).toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
    }
    expect(buffer.hasProposals()).toBe(false);
    expect(await buffer.invoke('dispatch_task', { new_goal, project_path: '/repo/app' })).toMatchObject({ ok: true });
    expect(buffer.compile('评估方案。')).toMatchObject({ targets: [{ directSession: { projectPath: '/repo/app' } }] });
  });

  it('opens a new independent session under an existing goal when task_id is omitted and enforces boundaries', async () => {
    const buffer = makeBuffer({ inputText: '独立审查下这个目标的实现' });
    expect(await buffer.invoke('dispatch_task', { goal_id: 'goal-a', project_path: '/unknown' }))
      .toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
    expect(await buffer.invoke('dispatch_task', { goal_id: 'goal-paused', project_path: '/repo/app' }))
      .toMatchObject({ ok: false, error_code: 'PAUSED_GOAL' });

    const locked = makeBuffer({ inputText: '独立审查', lockedGoalId: 'goal-paused' });
    expect(await locked.invoke('dispatch_task', { goal_id: 'goal-a', project_path: '/repo/app' }))
      .toMatchObject({ ok: false, error_code: 'PERMISSION_DENIED' });

    const observe = makeBuffer({ inputText: '独立审查', receipt: true, observeOnly: true });
    expect(await observe.invoke('dispatch_task', { goal_id: 'goal-a', project_path: '/repo/app' }))
      .toMatchObject({ ok: false, error_code: 'PERMISSION_DENIED' });

    const staged = await buffer.invoke('dispatch_task', { goal_id: 'goal-a', project_path: '/repo/app' });
    expect(staged).toMatchObject({ ok: true, staged: true });
    expect(buffer.compile('我会在原目标下新开只读执行会话做独立审查。')).toEqual({
      reply: '我会在原目标下新开只读执行会话做独立审查。',
      moveInputIds: [],
      targets: [{ activityId: 'goal-a', directSession: { projectPath: '/repo/app' } }],
    });

    const embeddedBuffer = makeBuffer({ inputText: '独立审查下这个目标的实现' });
    const embeddedOutput = '我会在原目标下新开只读执行会话做独立审查。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [{ tool: 'dispatch_task', goal_id: 'goal-a', project_path: '/repo/app' }],
    }) + '\n```';
    const embedded = await evaluateEmbeddedAgentBotActions(embeddedOutput, embeddedBuffer);
    expect(embedded.failures).toEqual([]);
    expect(embedded.route).toEqual({
      reply: '我会在原目标下新开只读执行会话做独立审查。',
      moveInputIds: [],
      targets: [{ activityId: 'goal-a', directSession: { projectPath: '/repo/app' } }],
    });
  });

  it('allows new_goal when quoting a pure main-chat reply and keeps quoted open goal non-binding', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-quote-goal-'));
    try {
      const noGoalRoute = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'quote-plain'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        messages: [{ id: 'plain-a', role: 'assistant', position: 0, text: '讨论结论', rootIds: [] }],
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        quotedMessage: { id: 'plain-a', text: '讨论结论' },
        input: { clientId: 'qp-1', text: '审查下这个实现', replyToClientId: 'plain-a' },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-qp',
          resumed: false,
          close: async () => {},
          async call() {
            host.emit({
              type: 'text',
              data: '我会新建只读审查目标。\n\n```cindy-actions\n' + JSON.stringify({
                actions: [{
                  tool: 'dispatch_task',
                  new_goal: { kind: 'question', title: '审查实现', description: '只读审查' },
                  project_path: '/repo/app',
                }],
              }) + '\n```',
            });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
      expect(noGoalRoute).toMatchObject({
        reply: '我会新建只读审查目标。',
        targets: [{
          new: { kind: 'question', goal: '审查实现' },
          directSession: { projectPath: '/repo/app' },
        }],
      });

      const sameGoalRoute = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'quote-open'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        quotedActivityId: 'goal-a',
        quotedMessage: { id: 'ga-1', text: '实现已完成', sourceActivityId: 'goal-a', sourceActivityState: 'open' },
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'qo-1', text: '独立审查下这个目标的实现', replyToClientId: 'ga-1' },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-qo',
          resumed: false,
          close: async () => {},
          async call() {
            host.emit({
              type: 'text',
              data: '我会在原目标下新开只读审查会话。\n\n```cindy-actions\n' + JSON.stringify({
                actions: [{ tool: 'dispatch_task', goal_id: 'goal-a', project_path: '/repo/app' }],
              }) + '\n```',
            });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
      expect(sameGoalRoute).toEqual({
        reply: '我会在原目标下新开只读审查会话。',
        moveInputIds: [],
        targets: [{ activityId: 'goal-a', directSession: { projectPath: '/repo/app' } }],
      });

      const independentFromQuote = await routeAgentBotInput({
        directory,
        scope: ['main', 'bot', 'quote-independent'],
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        sessionTools: baseTools,
        quotedActivityId: 'goal-a',
        quotedMessage: { id: 'ga-1', text: '实现已完成', sourceActivityId: 'goal-a', sourceActivityState: 'open' },
        activities: [{ id: 'goal-a', kind: 'project', goal: 'Fix bug A', status: 'settled', pendingInputs: [] }],
        input: { clientId: 'qi-1', text: '另外排查一下另一个任务为什么失败', replyToClientId: 'ga-1' },
        open: async (_durable, host: HostToolRun) => ({
          id: 'router-qi',
          resumed: false,
          close: async () => {},
          async call() {
            host.emit({
              type: 'text',
              data: '我会新建排查目标。\n\n```cindy-actions\n' + JSON.stringify({
                actions: [{
                  tool: 'dispatch_task',
                  new_goal: { kind: 'question', title: '排查另一任务失败原因', description: '只读排查' },
                  project_path: '/repo/app',
                }],
              }) + '\n```',
            });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
      expect(independentFromQuote).toMatchObject({
        reply: '我会新建排查目标。',
        targets: [{
          new: { kind: 'question', goal: '排查另一任务失败原因' },
          directSession: { projectPath: '/repo/app' },
        }],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('decomposes multi-target instructions faithfully and passes assistant context without leaking sibling text', async () => {
    const rawUserText = '「按需转入任务工作树」按推荐来。\n后面这个目标，按推荐步骤处理。';
    const worktreeGoalId = 'buddy-parallel:f87aef29-9b0a-4c82-852f-ec75c06c869c';
    const worktreeTaskId = 'ed4d47d9-4ac9-57bd-ac63-6c2577f5a39f';
    const planAGoalId = 'buddy-parallel:469ec3f1-0d56-48ed-86f1-950414fc8c3e';
    const planATaskId = '057854ef-beaf-5ea3-a2a4-6c2a8f5125c7';
    const priorAssistantId = 'agent-bot-publication:472ebd9b';

    const buffer = createAgentBotTurnProposalBuffer({
      inputId: 'buddy-parallel:8a225d7c',
      inputText: rawUserText,
      activities: [
        { id: worktreeGoalId, kind: 'project', goal: '提供按需转入任务工作树的规则与工具', status: 'settled', pendingInputs: [] },
        { id: planAGoalId, kind: 'project', goal: '审查单次回复加动作指令的实现并给出后续修改清单', status: 'settled', pendingInputs: [] },
      ],
      appendableGoalIds: new Set([worktreeGoalId, planAGoalId]),
      messages: [
        {
          id: priorAssistantId,
          role: 'assistant',
          position: 1,
          text: '1. 先补两处实现缺口；2. 重启验收；3. 后续改造。另外按需转入任务工作树等你确认。',
          rootIds: [],
        },
      ],
      sessionTools: {
        assistant: { name: '工作' },
        sessionId: 'lead-work',
        projects: ['/repo/cindy'],
        tasks: [
          { activityId: worktreeGoalId, sessionId: worktreeTaskId, title: '工作树', phase: 'reviewing', projectPath: '/repo/cindy', queued: 0, url: 'cindy://session/' + worktreeTaskId },
          { activityId: planAGoalId, sessionId: planATaskId, title: '方案A', phase: 'reviewing', projectPath: '/repo/cindy', queued: 0, url: 'cindy://session/' + planATaskId },
        ],
      },
    });

    const output = '好的，两件事已分别安排。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        {
          tool: 'dispatch_task',
          goal_id: worktreeGoalId,
          task_id: worktreeTaskId,
          instruction: '「按需转入任务工作树」按推荐来。',
        },
        {
          tool: 'dispatch_task',
          goal_id: planAGoalId,
          task_id: planATaskId,
          instruction: '方案 A 后续，按推荐步骤处理。',
          context_message_ids: [priorAssistantId],
        },
      ],
    }) + '\n```';

    const evaluated = await evaluateEmbeddedAgentBotActions(output, buffer);
    expect(evaluated.failures).toEqual([]);
    expect(evaluated.route).toMatchObject({
      reply: '好的，两件事已分别安排。',
      targets: [
        {
          activityId: worktreeGoalId,
          directSession: { sessionId: worktreeTaskId },
          instruction: '「按需转入任务工作树」按推荐来。',
        },
        {
          activityId: planAGoalId,
          directSession: { sessionId: planATaskId },
          instruction: '方案 A 后续，按推荐步骤处理。',
          context: { activities: [], inputs: [], messages: [priorAssistantId] },
        },
      ],
    });
    const targets = evaluated.route && 'targets' in evaluated.route ? evaluated.route.targets : [];
    const task1Text = directContinuationText(
      { ...targets[0]!, rootId: worktreeGoalId, state: 'running' },
      rawUserText,
      'buddy-parallel:8a225d7c',
      worktreeTaskId,
      { mixed: true },
    );
    const task2Text = directContinuationText(
      { ...targets[1]!, rootId: planAGoalId, state: 'running' },
      rawUserText,
      'buddy-parallel:8a225d7c',
      planATaskId,
      { mixed: true },
    );
    expect(task1Text).toBe('「按需转入任务工作树」按推荐来。');
    expect(task1Text).not.toContain('后面这个目标');
    expect(task1Text).not.toBe(rawUserText);
    expect(task2Text).toBe('方案 A 后续，按推荐步骤处理。');
    expect(task2Text).not.toContain('按需转入任务工作树');
    expect(task2Text).not.toBe(rawUserText);
  });

  it('rejects wrong-type constraints, unknown fields, and over-limit follow_ups in cindy-actions without silent drop', async () => {
    const buffer = makeBuffer({ inputText: '「按需转入任务工作树」按推荐来。\n后面这个目标，按推荐步骤处理。\n先不改数据库。' });
    const tooManyFollowUps = Array.from({ length: 25 }, (_, index) => ({
      goal_id: `goal-${index}`,
      action: 'waiting',
      summary: `等待 ${index}`,
    }));
    const output = '已收到，正在核验。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-1', instruction: '处理目标 A', constraints: '改为字符串应被拒绝' },
        { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-1', instruction: '处理目标 A', constraints: [123] },
        { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-1', instruction: '处理目标 A', bogus_field: true },
        { tool: 'manage_goal', action: 'update', goal_id: 'goal-a', title: 'T', description: 'D', extra: 1 },
        { tool: 'open_task', task_id: 'task-1', extra: true },
        { tool: 'submit_follow_ups', follow_ups: tooManyFollowUps },
      ],
    }) + '\n```';

    const evaluated = await evaluateEmbeddedAgentBotActions(output, buffer);
    expect(evaluated.route).toMatchObject({
      reply: '已收到，正在核验。',
      targets: [],
    });
    expect(evaluated.failures).toMatchObject([
      { tool: 'dispatch_task', goalId: 'goal-a', errorCode: 'INVALID_ARGS', reason: expect.stringContaining('constraints') },
      { tool: 'dispatch_task', goalId: 'goal-a', errorCode: 'INVALID_ARGS', reason: expect.stringContaining('constraints[0]') },
      { tool: 'dispatch_task', goalId: 'goal-a', errorCode: 'INVALID_ARGS', reason: expect.stringContaining('bogus_field') },
      { tool: 'manage_goal', goalId: 'goal-a', errorCode: 'INVALID_ARGS', reason: expect.stringContaining('extra') },
      { tool: 'open_task', taskId: 'task-1', errorCode: 'INVALID_ARGS', reason: expect.stringContaining('extra') },
      { tool: 'submit_follow_ups', errorCode: 'INVALID_ARGS', reason: expect.stringContaining('at most 24') },
    ]);
  });

  it('recovers only an unambiguous quoted title echoed in a single new task handoff', async () => {
    const inputText = '新建独立目标「核查依赖副本」，验证完成后归档。';
    const reply = '我会为「核查依赖副本」委托一个执行任务。';
    const task = { tool: 'dispatch_task', new_goal: { kind: 'project' }, project_path: '/repo/app',
      instruction: inputText, after_delivery: 'closeout_and_archive' };
    const evaluate = (actions: unknown[], text = inputText, response = reply) =>
      evaluateEmbeddedAgentBotActions(response + '\n```cindy-actions\n' + JSON.stringify({ actions }) + '\n```', makeBuffer({ inputText: text }));
    const recovered = await evaluate([task]);
    expect(recovered.failures).toEqual([]);
    expect(recovered.route).toMatchObject({ targets: [{
      new: { kind: 'project', goal: '核查依赖副本' }, instruction: inputText,
      directSession: { projectPath: '/repo/app' }, afterDelivery: 'closeout_and_archive',
    }] });
    for (const invalid of [
      await evaluate([task], inputText, '我会委托一个任务。'),
      await evaluate([task], inputText + '「另一目标」', reply + '「另一目标」'),
      await evaluate([task, task]),
      await evaluate([{ ...task, project_path: '/unknown' }]),
      await evaluate([{ ...task, new_goal: { kind: 'project', title: 1 } }]),
      await evaluate([{ ...task, goal_id: 'goal-a' }]),
    ]) {
      expect(invalid.route).toMatchObject({ targets: [] });
      expect(invalid.failures.length).toBeGreaterThan(0);
    }
  });

  it('rejects user write actions without a natural-language reply', async () => {
    for (const reply of ['', '{"targets":[]}', '<>']) {
      const result = await evaluateEmbeddedAgentBotActions(reply + (reply ? '\n' : '') + '```cindy-actions\n' + JSON.stringify({
        actions: [{ tool: 'dispatch_task', new_goal: { kind: 'question', title: 'Check B' }, project_path: null }],
      }) + '\n```', makeBuffer());
      expect(result.route).toMatchObject({ targets: [] });
      expect(result.failures).toEqual([{
        tool: 'actions',
        errorCode: 'INVALID_ARGS',
        reason: 'Write actions require a non-empty natural-language reply.',
      }]);
    }
  });

  it('rejects unsplit multi-target dispatch_task actions, invalid shared_request, and missing attachment_ids', async () => {
    const rawUserText = '「按需转入任务工作树」按推荐来。\n后面这个目标，按推荐步骤处理。';
    const unsplitBuffer = makeBuffer({ inputText: rawUserText, attachmentIds: new Set() });
    const unsplitOutput = '好的。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-1' },
        { tool: 'dispatch_task', goal_id: 'goal-paused', task_id: 'task-2', resume: true },
      ],
    }) + '\n```';
    const unsplit = await evaluateEmbeddedAgentBotActions(unsplitOutput, unsplitBuffer);
    expect(unsplit.route).toMatchObject({ reply: '好的。', targets: [] });
    expect(unsplit.failures).toMatchObject([
      { tool: 'dispatch_task', goalId: 'goal-a', errorCode: 'INVALID_ARGS' },
      { tool: 'dispatch_task', goalId: 'goal-paused', errorCode: 'INVALID_ARGS' },
    ]);

    const halfSplitBuffer = makeBuffer({ inputText: rawUserText, attachmentIds: new Set() });
    const halfSplit = await evaluateEmbeddedAgentBotActions('好的。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-1', instruction: '处理工作树' },
        { tool: 'dispatch_task', goal_id: 'goal-paused', task_id: 'task-2', resume: true, instruction: rawUserText },
      ],
    }) + '\n```', halfSplitBuffer);
    expect(halfSplit.failures).toMatchObject([
      { tool: 'dispatch_task', goalId: 'goal-paused', errorCode: 'INVALID_ARGS' },
    ]);
    expect(halfSplit.route && 'targets' in halfSplit.route ? halfSplit.route.targets : []).toHaveLength(1);

    const singleSharedBuffer = makeBuffer({ inputText: '审查这个问题', attachmentIds: new Set() });
    const singleShared = await evaluateEmbeddedAgentBotActions('好的。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [{ tool: 'dispatch_task', new_goal: { kind: 'question', title: 'Review' }, project_path: null, shared_request: true }],
    }) + '\n```', singleSharedBuffer);
    expect(singleShared.failures).toMatchObject([{ tool: 'dispatch_task', errorCode: 'INVALID_ARGS' }]);

    const validSharedBuffer = makeBuffer({ inputText: '分别从两个视角审查方案', attachmentIds: new Set() });
    const validShared = await evaluateEmbeddedAgentBotActions('已发起并行审查。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '视角一' }, project_path: null, shared_request: true },
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '视角二' }, project_path: null, shared_request: true },
      ],
    }) + '\n```', validSharedBuffer);
    expect(validShared.failures).toEqual([]);
    expect(validShared.route).toMatchObject({
      targets: [
        { new: { kind: 'question', goal: '视角一' }, sharedRequest: true },
        { new: { kind: 'question', goal: '视角二' }, sharedRequest: true },
      ],
    });

    const attachmentBuffer = createAgentBotTurnProposalBuffer({
      inputId: 'att-split-1',
      inputText: rawUserText,
      attachmentIds: new Set(['att-1', 'att-2']),
      activities: [
        { id: 'goal-a', kind: 'project', goal: 'Goal A', status: 'settled', pendingInputs: [] },
        { id: 'goal-b', kind: 'project', goal: 'Goal B', status: 'settled', pendingInputs: [] },
      ],
      appendableGoalIds: new Set(['goal-a', 'goal-b']),
      sessionTools: {
        ...baseTools,
        tasks: [
          { activityId: 'goal-a', sessionId: 'task-1', title: 'T1', phase: 'reviewing', projectPath: '/repo/app', queued: 0, url: 'cindy://session/task-1' },
          { activityId: 'goal-b', sessionId: 'task-2', title: 'T2', phase: 'reviewing', projectPath: '/repo/app', queued: 0, url: 'cindy://session/task-2' },
        ],
      },
    });
    const attResult = await evaluateEmbeddedAgentBotActions('好的。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-1', instruction: '处理工作树', attachment_ids: ['att-1'] },
        { tool: 'dispatch_task', goal_id: 'goal-b', task_id: 'task-2', instruction: '处理方案 A 后续' },
      ],
    }) + '\n```', attachmentBuffer);
    expect(attResult.failures).toMatchObject([
      { tool: 'dispatch_task', goalId: 'goal-b', errorCode: 'INVALID_ARGS', reason: expect.stringContaining('attachment_ids') },
    ]);
    expect(attResult.route && 'targets' in attResult.route ? attResult.route.targets : []).toHaveLength(1);
  });

  it('rejects legacy part slices that break instruction boundaries and fails closed in host continuation helpers', async () => {
    const boundaryBuffer = makeBuffer({ inputText: '不要关闭目标' });
    expect(await boundaryBuffer.invoke('dispatch_task', {
      goal_id: 'goal-a',
      task_id: 'task-1',
      part: '关闭目标',
    })).toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });

    const singleBuffer = makeBuffer({ inputText: '只处理这一个目标' });
    expect(await singleBuffer.invoke('dispatch_task', {
      goal_id: 'goal-a',
      task_id: 'task-1',
    })).toMatchObject({ ok: true, staged: true });

    const original = '「按需转入任务工作树」按推荐来。\n后面这个目标，按推荐步骤处理。\n先不改数据库。';
    const constraintStart = original.indexOf('先不改数据库。');
    expect(resolveAgentBotTargetText({ rootId: 'goal-a', state: 'running' } as never, original, true)).toBeUndefined();
    expect(resolveAgentBotTargetText({ rootId: 'goal-a', state: 'running' } as never, original, false)).toBe(original);
    expect(resolveAgentBotTargetText({ rootId: 'goal-a', state: 'running', sharedRequest: true } as never, original, true)).toBe(original);
    expect(directContinuationText(
      { rootId: 'goal-a', state: 'running', directSession: { sessionId: 'task-1' } },
      original,
      'in-1',
      'task-1',
      { mixed: true },
    )).toBeUndefined();
    expect(directContinuationText(
      {
        rootId: 'goal-a',
        state: 'running',
        directSession: { sessionId: 'task-1' },
        instruction: '方案 A 后续，按推荐步骤处理。',
        context: { activities: [], inputs: [], constraints: [{ inputId: 'in-1', start: constraintStart, end: constraintStart + '先不改数据库。'.length }] },
      },
      original,
      'in-1',
      'task-1',
      { mixed: true },
    )).toBe('方案 A 后续，按推荐步骤处理。\n先不改数据库。');

    expect(directToolInstructions).toContain('instruction');
    expect(directToolInstructions).toContain('context_message_ids');
    expect(directToolInstructions).toContain('shared_request');
    expect(directToolInstructions).toContain('attachment_ids');
    expect(directToolInstructions).toContain('use_quote');
    expect(directToolInstructions).toContain('do not infer, expand scope');
    expect(directToolInstructions).toContain('self-contained faithful instruction');
    expect(directToolInstructions).toContain('context_message_ids is optional read-only background');
  });

  it('allows self-contained per-target instructions for anaphoric continuations without requiring context_message_ids', async () => {
    const rawUserText = '「[验收测试-A] 多指令拆解甲」按推荐来。\n后面这个测试目标，按推荐步骤处理。';
    const summaryId = 'buddy-activity:result:a9730587-3968-51b0-acef-ca58bed6361d';
    const buffer = createAgentBotTurnProposalBuffer({
      inputId: 'buddy-parallel:4e72e020',
      inputText: rawUserText,
      activities: [
        { id: 'goal-a', kind: 'question', goal: '[验收测试-A] 多指令拆解甲', status: 'settled', pendingInputs: [] },
        { id: 'goal-b', kind: 'question', goal: '[验收测试-B] 多指令拆解乙', status: 'settled', pendingInputs: [] },
      ],
      appendableGoalIds: new Set(['goal-a', 'goal-b']),
      messages: [
        {
          id: summaryId,
          role: 'assistant',
          position: 10,
          text: '1. [验收测试-A] 推荐步骤：回复 ALPHA-OK。\n2. [验收测试-B] 推荐步骤：回复 BETA-OK。',
          rootIds: ['goal-a', 'goal-b'],
        },
      ],
      sessionTools: {
        assistant: { name: '工作' },
        sessionId: 'lead-work',
        projects: [],
        tasks: [
          { activityId: 'goal-a', sessionId: 'task-a', title: '甲', phase: 'completed', projectPath: null, queued: 0, url: 'cindy://session/task-a' },
          { activityId: 'goal-b', sessionId: 'task-b', title: '乙', phase: 'completed', projectPath: null, queued: 0, url: 'cindy://session/task-b' },
        ],
      },
    });
    const evaluated = await evaluateEmbeddedAgentBotActions('已分别安排。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'dispatch_task', goal_id: 'goal-a', task_id: 'task-a', instruction: '用户已确认按推荐步骤处理：回复测试暗号 ALPHA-OK，不做其他操作。' },
        { tool: 'dispatch_task', goal_id: 'goal-b', task_id: 'task-b', instruction: '用户已确认按推荐步骤处理：回复测试暗号 BETA-OK，不做其他操作。' },
      ],
    }) + '\n```', buffer);
    expect(evaluated.failures).toEqual([]);
    expect(evaluated.route).toMatchObject({
      targets: [
        { activityId: 'goal-a', instruction: '用户已确认按推荐步骤处理：回复测试暗号 ALPHA-OK，不做其他操作。' },
        { activityId: 'goal-b', instruction: '用户已确认按推荐步骤处理：回复测试暗号 BETA-OK，不做其他操作。' },
      ],
    });
    expect(evaluated.route && 'targets' in evaluated.route ? evaluated.route.targets : []).toHaveLength(2);
    const targetTexts = evaluated.route && 'targets' in evaluated.route
      ? evaluated.route.targets.map(target => target.instruction ?? '')
      : [];
    expect(targetTexts[0]).not.toContain('BETA-OK');
    expect(targetTexts[1]).not.toContain('ALPHA-OK');
    expect(targetTexts[0]).not.toBe(rawUserText);
    expect(targetTexts[1]).not.toBe(rawUserText);
  });

  it('tracks cross-turn attachmentSources only for selected historical IDs, ignores historical attachments on split checks, and rejects bad/excess IDs explicitly', async () => {
    const buffer = createAgentBotTurnProposalBuffer({
      inputId: 'turn-3',
      inputText: '修甲并查乙',
      activities: [
        { id: 'goal-a', kind: 'question', goal: '甲', status: 'settled', pendingInputs: [] },
        { id: 'goal-b', kind: 'question', goal: '乙', status: 'settled', pendingInputs: [] },
      ],
      appendableGoalIds: new Set(['goal-a', 'goal-b']),
      attachmentIds: new Set(['input:clip-1', 'input:clip-2', 'input:unrelated']),
      attachmentSources: new Map([
        ['input:clip-1', 'turn-1'],
        ['input:clip-2', 'turn-3'],
        ['input:unrelated', 'turn-0'],
      ]),
      unavailableAttachmentIds: new Map([['input:gone', 'blob_missing']]),
      hasCurrentAttachments: false,
      sessionTools: {
        assistant: { name: '工作' },
        sessionId: 'lead-work',
        projects: [],
        tasks: [],
      },
    });
    const okSplit = await evaluateEmbeddedAgentBotActions('已分别安排。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '读两张图' }, project_path: null, instruction: '读取这两张截图里的文字。', attachment_ids: ['input:clip-2', 'input:clip-1'] },
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '查乙' }, project_path: null, instruction: '只查乙问题。' },
      ],
    }) + '\n```', buffer);
    expect(okSplit.failures).toEqual([]);
    const targets = okSplit.route && 'targets' in okSplit.route ? okSplit.route.targets : [];
    expect(targets[0]).toMatchObject({
      attachmentIds: ['input:clip-2', 'input:clip-1'],
      attachmentSources: { 'input:clip-1': 'turn-1' },
    });
    expect(targets[1]?.attachmentIds).toBeUndefined();
    expect(targets[1]?.attachmentSources).toBeUndefined();

    const rejected = await evaluateEmbeddedAgentBotActions('尝试派发。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '坏附件' }, project_path: null, attachment_ids: ['input:gone', 'input:forged'] },
      ],
    }) + '\n```', buffer);
    expect(rejected.failures).toHaveLength(1);
    expect(rejected.failures[0]?.reason).toContain('input:gone (blob_missing)');
    expect(rejected.failures[0]?.reason).toContain('input:forged');

    const tooMany = await evaluateEmbeddedAgentBotActions('太多附件。\n\n```cindy-actions\n' + JSON.stringify({
      actions: [
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '超限' }, project_path: null, attachment_ids: Array.from({ length: 33 }, (_, i) => `input:a-${i}`) },
      ],
    }) + '\n```', buffer);
    expect(tooMany.failures).toMatchObject([{ tool: 'dispatch_task', errorCode: 'INVALID_ARGS' }]);
  });
});

it('preserves the read-only delivery policy for a continuing project review', async () => {
  const buffer = makeBuffer({ inputText: '继续审查，不修改项目' });
  expect(await buffer.invoke('dispatch_task', { goal_id: 'goal-a', task_id: 'task-1', after_delivery: 'deliver' }))
    .toMatchObject({ ok: true, staged: true });
  expect(buffer.compile('我会请原会话继续审查。')).toMatchObject({
    targets: [{ activityId: 'goal-a', directSession: { sessionId: 'task-1' }, afterDelivery: 'deliver' }],
  });
  expect(directToolInstructions).toContain('"deliver" for read-only');
  expect(directToolInstructions).toContain('"report" for changes');
});
