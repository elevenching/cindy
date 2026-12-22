import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { agentBotPreparation, routeAgentBotInput } from '../agentBotRoutingHistory.js';
import { createNativeActivityTurnWaiters, publishRetriedNativeActivityReply } from '../agentBotNativeTurn.js';
import type { HostToolRun } from '../../local-agent/server.js';
import { observeAgentBotCacheRequest } from '../../maker-host/agent-bot-cache-diagnostics.js';

it('routes explicit single-activity closeout commands through the model instead of a regex shortcut', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-closeout-model-'));
  const open = vi.fn(async (_route: unknown, host: HostToolRun) => ({
    id: 'router-closeout', resumed: false, close: async () => {},
    async call() {
      await host.invoke('control_goal', { action: 'closeout_only', goal_id: 'activity-a', mode: 'now' });
      host.emit({ type: 'text', data: '已发起收尾。' });
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  }));
  const sessionTools = {
    sessionId: 'main',
    assistant: { name: 'Cindy' },
    projects: [],
    tasks: [],
  };
  try {
    const route = await routeAgentBotInput({
      directory, open, scope: ['lead', 'closeout-model'], signal: new AbortController().signal, assertCurrent: async () => {},
      sessionTools,
      useMainChatTools: true,
      activities: [{ id: 'activity-a', kind: 'project', goal: '完成一个任务', status: 'settled', pendingInputs: [] }],
      input: { clientId: 'closeout-0', text: '那就收尾' },
    });
    expect(route).toEqual({
      reply: '已发起收尾。',
      targets: [{ activityId: 'activity-a', intent: 'closeout_only', mode: 'now' }],
      moveInputIds: [],
    });
    expect(open).toHaveBeenCalledTimes(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('retries one quoted lifecycle command with the control tool when the first model turn omitted the tool call', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-closeout-retry-'));
  let calls = 0;
  const payloads: string[] = [];
  const open = vi.fn(async (_route: { instructions?: string }, host: HostToolRun) => ({
    id: 'router-closeout-retry', resumed: calls > 0, close: async () => {},
    async call(_method: string, input: { parts: { text: string }[] }) {
      payloads.push(input.parts[0]!.text);
      calls++;
      if (calls === 1) {
        host.emit({ type: 'text', data: '这项操作的对象或授权条件还没核实，已暂停。' });
      } else {
        await host.invoke('control_goal', { action: 'closeout', goal_id: 'activity-a', mode: 'now' });
        host.emit({ type: 'text', data: '已发起收尾归档。' });
      }
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  }));
  const sessionTools = { sessionId: 'main', assistant: { name: 'Cindy' }, projects: [], tasks: [] };
  try {
    const route = await routeAgentBotInput({
      directory, open, scope: ['lead', 'closeout-retry'], signal: new AbortController().signal,
      assertCurrent: async () => {}, sessionTools, useMainChatTools: true,
      activities: [{ id: 'activity-a', kind: 'project', goal: '完成一个任务', status: 'settled', pendingInputs: [] }],
      quotedActivityId: 'activity-a',
      quotedMessage: { id: 'quoted-result', text: '完成一个任务', sourceActivityId: 'activity-a', sourceActivityState: 'open' },
      input: { clientId: 'closeout-retry-0', text: '收尾归档', replyToClientId: 'quoted-result' },
    });
    expect(route).toEqual({
      reply: '已发起收尾归档。',
      targets: [{ activityId: 'activity-a', intent: 'closeout', mode: 'now' }],
      moveInputIds: [],
    });
    expect(open).toHaveBeenCalledTimes(2);
    expect(JSON.parse(payloads[1]!).eventRules).toContain(
      'The owner gave one explicit lifecycle command for the single explicitly referenced or quoted open goal, but the previous response omitted the required control action. Include a concise natural-language reply followed by one trailing ```cindy-actions fenced JSON block {"actions":[{"tool":"control_goal","action":"closeout_only|archive_only|closeout","goal_id":"<ownerMessage.referencedGoalId or quotedReference.sourceActivityId>","mode":"now"}]} matching the request. Do not answer with a clarification. The host will perform the real authorization and precondition checks.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('retries a referenced lifecycle command after a JSON no-action response on the non-tool router path and persists settled checkpoint', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-referenced-closeout-retry-'));
  let calls = 0;
  const payloads: string[] = [];
  const open = vi.fn(async (_route: unknown, host: HostToolRun) => ({
    id: 'router-referenced-closeout-retry', resumed: calls > 0, close: async () => {},
    async call(_method: string, input: { parts: { text: string }[] }) {
      payloads.push(input.parts[0]!.text);
      calls++;
      host.emit({ type: 'text', data: calls === 1
        ? '{"reply":"这项操作的对象或授权条件还没核实，已暂停。","targets":[]}'
        : calls === 2
          ? '```json\n{"reply":"已发起收尾归档。","targets":[{"activityId":"activity-a","intent":"closeout","mode":"now"}]}\n```'
          : '{"reply":"好的。","targets":[]}' });
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  }));
  try {
    const route = await routeAgentBotInput({
      directory, open, scope: ['lead', 'referenced-closeout-retry'], signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [{ id: 'activity-a', kind: 'project', goal: '完成一个任务', status: 'settled', pendingInputs: [] }],
      input: { clientId: 'referenced-closeout-retry-0', text: '收尾归档', referencedGoalId: 'activity-a' },
    });
    expect(route).toEqual({
      reply: '已发起收尾归档。',
      targets: [{ activityId: 'activity-a', intent: 'closeout', mode: 'now', part: undefined, context: { activities: [], inputs: [] } }],
      moveInputIds: [],
    });
    expect(open).toHaveBeenCalledTimes(2);
    const retryRules = JSON.parse(payloads[1]!).eventRules[0] as string;
    expect(retryRules).toContain('Return minified JSON with targets:');
    expect(retryRules).not.toContain('Call control_goal');

    await routeAgentBotInput({
      directory, open, scope: ['lead', 'referenced-closeout-retry'], signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [{ id: 'activity-a', kind: 'project', goal: '完成一个任务', status: 'settled', pendingInputs: [] }],
      input: { clientId: 'referenced-closeout-next', text: '谢谢' },
    });
    expect(JSON.parse(payloads[2]!)).not.toHaveProperty('priorInputOutcomeUnknown');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('uses the plain-text retried response instead of discarding it on the tool path', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-closeout-retry-plain-'));
  let calls = 0;
  const open = vi.fn(async (_route: unknown, host: HostToolRun) => ({
    id: 'router-closeout-retry-plain', resumed: calls > 0, close: async () => {},
    async call() {
      calls++;
      host.emit({ type: 'text', data: calls === 1 ? '首次回复。' : '重试后的明确说明。' });
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  }));
  const sessionTools = { sessionId: 'main', assistant: { name: 'Cindy' }, projects: [], tasks: [] };
  try {
    const route = await routeAgentBotInput({
      directory, open, scope: ['lead', 'closeout-retry-plain'], signal: new AbortController().signal,
      assertCurrent: async () => {}, sessionTools, useMainChatTools: true,
      activities: [{ id: 'activity-a', kind: 'project', goal: '完成一个任务', status: 'settled', pendingInputs: [] }],
      input: { clientId: 'closeout-retry-plain-0', text: '收尾归档', referencedGoalId: 'activity-a' },
    });
    expect(open).toHaveBeenCalledTimes(2);
    expect(route).toMatchObject({ targets: [], reply: '重试后的明确说明。' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('retries on the tool path when a referenced lifecycle command first returns JSON targets:[]', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-closeout-retry-tool-json-'));
  let calls = 0;
  const payloads: string[] = [];
  const open = vi.fn(async (_route: unknown, host: HostToolRun) => ({
    id: 'router-closeout-retry-tool-json', resumed: calls > 0, close: async () => {},
    async call(_method: string, input: { parts: { text: string }[] }) {
      payloads.push(input.parts[0]!.text);
      calls++;
      if (calls === 1) {
        host.emit({ type: 'text', data: '{"reply":"这项操作的对象或授权条件还没核实，已暂停。","targets":[]}' });
      } else {
        await host.invoke('control_goal', { action: 'closeout', goal_id: 'activity-a', mode: 'now' });
        host.emit({ type: 'text', data: '已发起收尾归档。' });
      }
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  }));
  const sessionTools = { sessionId: 'main', assistant: { name: 'Cindy' }, projects: [], tasks: [] };
  try {
    const route = await routeAgentBotInput({
      directory, open, scope: ['lead', 'closeout-retry-tool-json'], signal: new AbortController().signal,
      assertCurrent: async () => {}, sessionTools, useMainChatTools: true,
      activities: [{ id: 'activity-a', kind: 'project', goal: '完成一个任务', status: 'settled', pendingInputs: [] }],
      input: { clientId: 'closeout-retry-tool-json-0', text: '收尾归档', referencedGoalId: 'activity-a' },
    });
    expect(open).toHaveBeenCalledTimes(2);
    expect(JSON.parse(payloads[1]!).eventRules.join('\n')).toContain('Include a concise natural-language reply followed by one trailing ```cindy-actions fenced JSON block');
    expect(route).toEqual({
      reply: '已发起收尾归档。',
      targets: [{ activityId: 'activity-a', intent: 'closeout', mode: 'now' }],
      moveInputIds: [],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('does not retry a referenced lifecycle question, negation, conditional, or status query', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-closeout-no-retry-'));
  const open = vi.fn(async (_route: unknown, host: HostToolRun) => ({
    id: 'router-closeout-no-retry', resumed: false, close: async () => {},
    async call() {
      host.emit({ type: 'text', data: '{"targets":[],"reply":"我先说明当前状态。"}' });
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  }));
  const sessionTools = { sessionId: 'main', assistant: { name: 'Cindy' }, projects: [], tasks: [] };
  const nonCommands = [
    '这个目标收尾了吗？',
    '讨论一下这个目标的收尾流程',
    '收尾？',
    '归档?',
    '不收尾',
    '未收尾',
    '修完再收尾',
    '为什么收尾',
    '收尾进度',
  ];
  try {
    for (const [index, text] of nonCommands.entries()) {
      await routeAgentBotInput({
        directory, open, scope: ['lead', 'closeout-no-retry', index], signal: new AbortController().signal,
        assertCurrent: async () => {}, sessionTools, useMainChatTools: true,
        activities: [{ id: 'activity-a', kind: 'project', goal: '完成一个任务', status: 'settled', pendingInputs: [] }],
        input: { clientId: `closeout-no-retry-${index}`, text, referencedGoalId: 'activity-a' },
      });
    }
    expect(open).toHaveBeenCalledTimes(nonCommands.length);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps closeout routing model-driven for multiple activities, questions, negations, conditionals, or discussions', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-closeout-multiple-'));
  const open = vi.fn(async (_route: unknown, host: HostToolRun) => ({
    id: 'router', resumed: false, close: async () => {},
    async call() {
      host.emit({ type: 'text', data: '{"targets":[],"reply":"请指定要收尾的目标"}' });
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  }));
  const sessionTools = { sessionId: 'main', assistant: { name: 'Cindy' }, projects: [], tasks: [] };
  try {
    await expect(routeAgentBotInput({
      directory, open, scope: ['lead', 'multi'], signal: new AbortController().signal, assertCurrent: async () => {},
      sessionTools,
      activities: [
        { id: 'activity-a', kind: 'project', goal: '任务 A', status: 'settled', pendingInputs: [] },
        { id: 'activity-b', kind: 'project', goal: '任务 B', status: 'in_progress', pendingInputs: [] },
      ], input: { clientId: 'closeout-multi', text: '那就收尾' },
    })).resolves.toMatchObject({ targets: [], reply: '请指定要收尾的目标' });
    const nonCommands = [
      '这个目标收尾了吗？',
      '收尾吗？',
      '不要收尾',
      '如果可以就收尾',
      '讨论一下活动收尾流程',
      '修完再收尾',
    ];
    for (const [index, text] of nonCommands.entries()) {
      await routeAgentBotInput({
        directory, open, scope: ['lead', 'non', index], signal: new AbortController().signal, assertCurrent: async () => {},
        sessionTools,
        activities: [{ id: 'activity-a', kind: 'project', goal: '任务 A', status: 'settled', pendingInputs: [] }],
        input: { clientId: `non-closeout-${index}`, text },
      });
    }
    expect(open).toHaveBeenCalledTimes(1 + nonCommands.length);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('allows a single control intent alongside a reply to a question without part-splitting deadlock', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-control-question-'));
  const sessionTools = { sessionId: 'main', assistant: { name: 'Cindy' }, projects: [], tasks: [] };
  const rules: Array<string | undefined> = [];
  const open = vi.fn(async (durable: { instructions?: string }, host: HostToolRun) => {
    rules.push(durable.instructions);
    return {
      id: 'router', resumed: false, close: async () => {},
      async call() {
        host.emit({
          type: 'text',
          data: '{"reply":"已经核对完成，现在收尾。","targets":[{"activityId":"activity-a","intent":"closeout_only","mode":"now"}]}',
        });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  });
  try {
    const route = await routeAgentBotInput({
      directory, open, scope: ['lead'], signal: new AbortController().signal, assertCurrent: async () => {},
      sessionTools,
      activities: [{ id: 'activity-a', kind: 'project', goal: '任务 A', status: 'settled', pendingInputs: [] }],
      input: { clientId: 'control-q', text: '好了没？先收尾' },
    });
    expect(route).toEqual({
      reply: '已经核对完成，现在收尾。',
      targets: [{ activityId: 'activity-a', intent: 'closeout_only', mode: 'now', part: undefined, context: { activities: [], inputs: [] } }],
      moveInputIds: [],
    });
    expect(rules[0]).toContain('目标');
    expect(rules[0]).toContain('activity');
    expect(open).toHaveBeenCalledTimes(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('includes the concrete validation error and single-object reminder in routing repair prompts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-repair-detail-'));
  const sends: string[] = [];
  const rules: Array<string | undefined> = [];
  let attempt = 0;
  const open = vi.fn(async (durable: { instructions?: string }, host: HostToolRun) => {
    rules.push(durable.instructions);
    return {
      id: 'router', resumed: false, close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        sends.push((input.parts as { text: string }[])[0]!.text);
        attempt += 1;
        const output = attempt === 1
          ? '{"reply":"先看一下。","targets":[{"activityId":"activity-a"}]}'
          : '{"reply":"先看一下。","targets":[{"activityId":"activity-a","part":"再查一下"}]}';
        host.emit({ type: 'text', data: output });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  });
  try {
    const route = await routeAgentBotInput({
      directory, open, scope: ['lead'], signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [{ id: 'activity-a', kind: 'project', goal: '任务 A', status: 'settled', pendingInputs: [] }],
      input: { clientId: 'repair-1', text: '怎么样了？再查一下' },
    });
    expect(route).toMatchObject({
      reply: '先看一下。',
      targets: [{ activityId: 'activity-a', part: '再查一下' }],
    });
    expect(rules[0]).toContain('目标');
    expect(rules[0]).toContain('activity');
    expect(sends).toHaveLength(2);
    expect(JSON.parse(sends[1]!).repair).toContain('Validation error: Separate each delegated slice from the directly answered question.');
    expect(JSON.parse(sends[1]!).repair).toContain('never a {"decisions":[...]} wrapper');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('resumes one discriminator and appends only a new input and changed activity data', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-'));
  const sends: string[] = [];
  const rules: Array<string | undefined> = [];
  const resumes: Array<string | undefined> = [];
  const sample = vi.fn();
  const open = async ({ resume, instructions }: { resume?: string; instructions?: string }, host: HostToolRun) => {
    resumes.push(resume);
    rules.push(instructions);
    return {
      id: 'native-discriminator', resumed: Boolean(resume), close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        sends.push((input.parts as { text: string }[])[0]!.text);
        observeAgentBotCacheRequest('native-discriminator', 'http', 'http://localhost/v1', Buffer.from('{"input":[]}'))?.receive({
          type: 'response.completed', response: { usage: { input_tokens: 2400, input_tokens_details: { cached_tokens: 0 } } },
        });
        host.emit({ type: 'text', data: '{"kind":"question","goal":"Independent request"}' });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const first = { directory, open, observeCodexCache: true, sample, scope: ['lead', 'bot'], signal: new AbortController().signal,
      assertCurrent: async () => {}, compactionObservable: true, activities: [{ id: 'existing', kind: 'question' as const, goal: 'Previously tracked', pendingInputs: [] }] };
    await routeAgentBotInput({ ...first, input: { clientId: 'A', text: 'first input' } });
    await routeAgentBotInput({ ...first, input: { clientId: 'B', text: 'new input' } });
    await routeAgentBotInput({ ...first, input: { clientId: 'B', text: 'new input' } });
    expect(resumes).toEqual([undefined, 'native-discriminator']);
    expect(sample).toHaveBeenCalledTimes(2);
    expect(sample).toHaveBeenLastCalledWith(expect.objectContaining({ resumed: true, upstreamCache: expect.objectContaining({
      observation: 'reported', prefix: 'preserved', cachedTokens: 0,
    }) }));
    expect(observeAgentBotCacheRequest('native-discriminator', 'http', 'http://localhost/v1', Buffer.from('{}'))).toBeUndefined();
    expect(rules[0]).toContain('Return minified JSON only');
    expect(rules[1]).toBe(rules[0]);
    expect(JSON.parse(sends[0]!).ownerMessage.text).toBe('first input');
    expect(sends[0]).toContain('Previously tracked');
    expect(JSON.parse(sends[1]!)).toEqual({
      source: 'user', updated: [], removed: [], ineligibleActivityIds: [], continuableActivities: [{ activityId: 'existing' }], ownerMessage: { clientId: 'B', text: 'new input' },
    });
    await routeAgentBotInput({ ...first, activities: [{ ...first.activities[0]!, pendingQuestions: ['现在重启吗？'] }],
      input: { clientId: 'C', text: '现在重启' } });
    expect(JSON.parse(sends[2]!).activityEvents).toEqual([{ id: 'existing', pendingQuestions: ['现在重启吗？'] }]);
    await routeAgentBotInput({ ...first, input: { clientId: 'D', text: 'next' } });
    expect(JSON.parse(sends[3]!).activityEvents).toEqual([{ id: 'existing', pendingQuestions: null }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('retries an omitted group mode, preserves the decision on replay, and never starts a group from a receipt', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-group-'));
  const sends: string[] = [];
  const rules: Array<string | undefined> = [];
  const targets = ['Cost', 'Access', 'Safety'].map(speakerLabel => ({
    new: { kind: 'question', goal: 'Discuss ' + speakerLabel }, part: speakerLabel, speakerLabel,
  }));
  const open = async (_route: { resume?: string; instructions?: string }, host: HostToolRun) => {
    rules.push(_route.instructions);
    return {
      id: 'group-discriminator', resumed: Boolean(_route.resume), close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        sends.push((input.parts as { text: string }[])[0]!.text);
        const result = sends.length === 1 ? targets : targets.map(target => ({ ...target, collaborationMode: 'round_robin',
          collaborationRole: target.speakerLabel === 'Access' ? 'moderator' : 'participant' }));
        host.emit({ type: 'text', data: JSON.stringify({ targets: result }) });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const options = { directory, open, scope: ['lead', 'discussion-bot'], signal: new AbortController().signal,
      assertCurrent: async () => {}, activities: [], input: { clientId: 'cohort', text: 'Cost, Access, Safety' } };
    const parsed = await routeAgentBotInput(options);
    expect(parsed).toMatchObject({ targets: targets.map(target => ({ ...target, collaborationMode: 'round_robin' })) });
    expect(await routeAgentBotInput(options)).toEqual(parsed);
    expect(sends).toHaveLength(2);
    expect(rules[1]).toBe(rules[0]);
    expect(rules[1]).toContain('collaborationMode:"round_robin"');
    const fromReceipt = await routeAgentBotInput({ ...options, input: { clientId: 'receipt', text: 'A result' },
      receipt: { ownerInputId: 'cohort', rootId: 'source', messageId: 'publication', depth: 1 } });
    expect(fromReceipt).toEqual({ targets: [], moveInputIds: [] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('completes the native wait only for the accepted activity and input', async () => {
  const turns = createNativeActivityTurnWaiters();
  const signal = new AbortController().signal;
  const waiting = turns.wait('lane-A', 'input-2', signal, async () => {
    turns.settle('lane-B', ['input-2'], { outcome: 'failed' });
    turns.settle('lane-A', ['input-1'], { outcome: 'failed', idleTimeout: true });
    turns.settle('lane-A', ['input-2'], { outcome: 'completed', outputId: 'final-answer' });
  });
  await expect(waiting).resolves.toEqual({ outcome: 'completed', outputId: 'final-answer' });
});

it('keeps a confirmed idle timeout tied to the original activity input', async () => {
  const turns = createNativeActivityTurnWaiters();
  const waiting = turns.wait('lane', 'owner-status', new AbortController().signal, async () => {
    expect(turns.settle('lane', ['owner-status'], { outcome: 'failed', idleTimeout: true })).toBe(true);
  });
  await expect(waiting).resolves.toEqual({ outcome: 'failed', idleTimeout: true });
  expect(turns.settle('lane', ['owner-status'], { outcome: 'completed', outputId: 'late-answer' })).toBe(false);
});

it('publishes and settles an exact manual retry after the original waiter has failed', async () => {
  const turns = createNativeActivityTurnWaiters();
  const signal = new AbortController().signal;
  const waiting = turns.wait('lane', 'source', signal, async () => {
    expect(turns.settle('lane', ['source'], { outcome: 'failed' })).toBe(true);
  });
  await expect(waiting).resolves.toEqual({ outcome: 'failed' });
  expect(turns.settle('lane', ['source'], { outcome: 'completed', outputId: 'retry-output' })).toBe(false);
  const assertCurrent = vi.fn(async () => {});
  const readReply = vi.fn(async () => 'Recovered result');
  const publish = vi.fn(async (_text: string) => ({ delegated: false }));
  const settle = vi.fn(async (_delegated: boolean) => {});
  await publishRetriedNativeActivityReply({ assertCurrent, readReply, publish, settle }, false);
  expect(publish).toHaveBeenCalledExactlyOnceWith('Recovered result');
  expect(settle).toHaveBeenCalledExactlyOnceWith(false);
  expect(publish).toHaveBeenCalledBefore(settle);
});

it('leaves an empty or unconfirmed manual retry unsettled', async () => {
  const assertCurrent = vi.fn(async () => {});
  const readReply = vi.fn(async () => '');
  const publish = vi.fn(async (_text: string) => ({ delegated: false }));
  const settle = vi.fn(async (_delegated: boolean) => {});
  const ports = { assertCurrent, readReply, publish, settle };
  await publishRetriedNativeActivityReply(ports, false);
  expect(publish).not.toHaveBeenCalled();
  readReply.mockResolvedValueOnce('Already persisted');
  publish.mockRejectedValueOnce(new Error('Reply delivery unconfirmed'));
  await expect(publishRetriedNativeActivityReply(ports, false)).rejects.toThrow('Reply delivery unconfirmed');
  expect(settle).not.toHaveBeenCalled();
});

it('rebuilds a legacy discriminator once to move the routing rules into the system slot and forwards non-quantitative summaries', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-upgrade-'));
  const sends: string[] = [];
  const rules: Array<string | undefined> = [];
  const resumes: Array<string | undefined> = [];
  const open = async ({ resume, instructions }: { resume?: string; instructions?: string }, host: HostToolRun) => {
    resumes.push(resume);
    rules.push(instructions);
    return {
      id: 'native-discriminator', resumed: Boolean(resume), close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        sends.push((input.parts as { text: string }[])[0]!.text);
        host.emit({ type: 'text', data: '{"kind":"append","activityId":"old-root","moveInputIds":[]}' });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const scope = ['lead', 'bot'];
    const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    const file = path.join(directory, `${key}.json`);
    await writeFile(file, JSON.stringify({
      version: 1,
      resume: 'native-discriminator',
      offered: {},
    }), 'utf8');

    const activities = [{
      id: 'old-root',
      kind: 'project' as const,
      goal: 'Fix retry loop',
      status: 'settled' as const,
      pendingInputs: [],
      conclusion: 'Deployed patch to staging',
      projects: [{ id: 'p-1', title: 'Retry fix', state: 'completed' as const }],
    }];
    const common = {
      directory,
      open,
      scope,
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities,
      quotedActivityId: 'old-root',
    };

    await routeAgentBotInput({ ...common, input: { clientId: 'C1', text: 'Follow up on that fix' } });
    await routeAgentBotInput({ ...common, input: { clientId: 'C2', text: 'Another follow-up' } });

    expect(resumes).toEqual([undefined, 'native-discriminator']);
    expect(rules[0]).toContain('For prior results include "context":{"activities":["ID"]}');
    expect(rules[0]).toContain('Split independent work');
    expect(sends[0]).toContain('"status":"settled"');
    expect(sends[0]).toContain('"projects":[{"phase":"completed"}]');
    expect(sends[0]).not.toMatch(/turnCount|roundCount/i);

    expect(JSON.parse(sends[1]!)).toEqual({
      source: 'user', updated: [],
      removed: [],
      ineligibleActivityIds: [],
      continuableActivities: [{ activityId: 'old-root' }],
      ownerMessage: { clientId: 'C2', text: 'Another follow-up' },
      activeActivities: [{ id: 'old-root', goal: 'Fix retry loop', status: 'settled' }],
    });

    const persisted = JSON.parse(await readFile(file, 'utf8')) as { instructionHash?: string };
    expect(typeof persisted.instructionHash).toBe('string');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


it('offers changed turns once, rebuilding the full index when the model changes or its thread disappears', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-turns-'));
  const resumes: Array<string | undefined> = [];
  const sends: string[] = [];
  let unavailable = false;
  const open = async ({ resume }: { resume?: string }, host: HostToolRun) => {
    resumes.push(resume);
    if (resume && unavailable) throw Object.assign(new Error('History removed'), { code: 'RESUME_UNAVAILABLE' });
    return {
      id: 'native', resumed: Boolean(resume), close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        sends.push((input.parts as { text: string }[])[0]!.text);
        host.emit({ type: 'text', data: '{"kind":"append","activityId":"root"}' });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const turns = [{ rootId: 'root', inputId: 'old', ownerText: 'Prior input' }];
    const options = { directory, open, scope: ['lead'], assertCurrent: async () => {},
      signal: new AbortController().signal,
      activities: [{ id: 'root', kind: 'question' as const, goal: 'Old work', pendingInputs: [] }] };
    const route = (clientId: string, modelIdentity = 'model A', answered = false) =>
      routeAgentBotInput({ ...options, modelIdentity, input: { clientId, text: 'Continue' },
        turns: answered ? [{ ...turns[0]!, answerId: 'r', answerExcerpt: 'A previous answer' }] : turns });
    await route('one');
    await route('two');
    await route('three', 'model A', true);
    await route('four', 'model B', true);
    unavailable = true;
    await route('five', 'model B', true);
    expect(resumes).toEqual([undefined, 'native', 'native', undefined, 'native', undefined]);
    const payloads = sends.map(prompt => JSON.parse(prompt.split('\n').at(-1)!));
    expect(payloads.map(payload => payload.turnUpdates.length)).toEqual([1, 0, 1, 1, 1]);
    expect(payloads[2].turnUpdates[0].answerExcerpt).toBe('A previous answer');
    expect(payloads[4].updated[0].id).toBe('root');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('repairs a malformed activity reference in the native session and never persists bad output', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-recover-'));
  const calls: Array<{ resume?: string; instructions?: string; text: string }> = [];
  let seq = 0;
  const open = async ({ resume, instructions }: { resume?: string; instructions?: string }, host: HostToolRun) => {
    seq += 1;
    const id = `discriminator-${seq}`;
    return {
      id,
      resumed: Boolean(resume),
      close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        const text = (input.parts as { text: string }[])[0]!.text;
        calls.push({ resume, instructions, text });
        const payload = resume && calls.length === 2
          ? '{"targets":[{"activityId":{"kind":"question","goal":"Check tasks"}}]}'
          : calls.length === 1
            ? '{"targets":[{"new":{"kind":"question","goal":"Initial task"}}]}'
            : '{"targets":[{"new":{"kind":"question","goal":"Check tasks"}}]}';
        host.emit({ type: 'text', data: payload });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const scope = ['lead', 'bot'];
    const common = {
      directory, open, scope, signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [{ id: 'existing', kind: 'question' as const, goal: 'Earlier work', pendingInputs: [] }],
    };
    await routeAgentBotInput({ ...common, input: { clientId: 'in-1', text: 'First question' } });
    const recovered = await routeAgentBotInput({ ...common, input: { clientId: 'in-2', text: 'Check tasks' } });

    expect(calls.map(c => c.resume)).toEqual([undefined, 'discriminator-1', 'discriminator-2']);
    expect(calls[2]!.instructions).toBe(calls[0]!.instructions);
    expect(calls[2]!.instructions).toContain('Only express lifecycle commands on the specified activity itself use intent');
    expect(JSON.parse(calls[1]!.text).ownerMessage.text).toBe('Check tasks');
    expect(Object.keys(JSON.parse(calls[2]!.text))).toEqual(['repair']);
    expect(recovered).toMatchObject({ targets: [{ new: { kind: 'question', goal: 'Check tasks' } }] });

    const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    const saved = JSON.parse(await readFile(path.join(directory, `${key}.json`), 'utf8')) as {
      resume?: string;
      settled?: { inputId: string; output: string };
    };
    expect(saved.resume).toBe('discriminator-3');
    expect(saved.settled?.inputId).toBe('in-2');
    expect(JSON.parse(saved.settled!.output)).toMatchObject({ targets: [{ new: { kind: 'question', goal: 'Check tasks' } }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('discards corrupt settled output and resets poisoned state after repeated invalid outputs', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-corrupt-'));
  const scope = ['lead', 'bot'];
  const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  const file = path.join(directory, `${key}.json`);
  const resumes: Array<string | undefined> = [];
  let mode: 'fail' | 'succeed' = 'succeed';
  const open = async ({ resume }: { resume?: string }, host: HostToolRun) => {
    resumes.push(resume);
    return {
      id: `session-${resumes.length}`,
      resumed: Boolean(resume),
      close: async () => {},
      async call() {
        host.emit({
          type: 'text',
          data: mode === 'fail'
            ? '{"targets":[{"activityId":{"kind":"question","goal":"Broken"}}]}'
            : '{"targets":[{"new":{"kind":"question","goal":"Recovered"}}]}',
        });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    await writeFile(file, JSON.stringify({
      version: 1,
      resume: 'poisoned-session',
      offered: { existing: 'hash' },
      settled: { inputId: 'bad-1', output: '{"targets":[{"activityId":{"kind":"question","goal":"Broken"}}]}' },
    }), 'utf8');

    const result = await routeAgentBotInput({
      directory, open, scope, signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [], input: { clientId: 'bad-1', text: 'Retry after corrupt settled' },
    });
    expect(resumes).toEqual([undefined]);
    expect(result).toMatchObject({ targets: [{ new: { kind: 'question', goal: 'Recovered' } }] });

    mode = 'fail';
    await expect(routeAgentBotInput({
      directory, open, scope, signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [], input: { clientId: 'bad-2', text: 'Persistently invalid' },
    })).rejects.toThrow();

    const cleaned = JSON.parse(await readFile(file, 'utf8')) as {
      resume?: string;
      pending?: string;
      settled?: unknown;
      offered: Record<string, string>;
    };
    expect(cleaned.resume).toBeUndefined();
    expect(cleaned.pending).toBeUndefined();
    expect(cleaned.settled).toBeUndefined();
    expect(cleaned.offered).toEqual({});

    mode = 'succeed';
    const next = await routeAgentBotInput({
      directory, open, scope, signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [], input: { clientId: 'ok-3', text: 'Next clean question' },
    });
    expect(resumes.at(-1)).toBeUndefined();
    expect(next).toMatchObject({ targets: [{ new: { kind: 'question', goal: 'Recovered' } }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('forwards archived quoted turns as read-only background while rejecting append to the archived activity', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-archived-quote-'));
  const sends: string[] = [];
  let reply = '{"targets":[{"new":{"kind":"question","goal":"Follow-up work"},"useQuote":true,"context":{"activities":["archived-root"],"inputs":[]}}]}';
  const open = async ({ resume }: { resume?: string }, host: HostToolRun) => ({
    id: 'disc-archived',
    resumed: Boolean(resume),
    close: async () => {},
    async call(_method: string, input: Record<string, unknown>) {
      sends.push((input.parts as { text: string }[])[0]!.text);
      host.emit({ type: 'text', data: reply });
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  });
  try {
    const turns = [{ rootId: 'archived-root', inputId: 'old-1', ownerText: 'Old question', answerId: 'ans-1', answerExcerpt: 'Old answer' }];
    const routed = await routeAgentBotInput({
      directory, open, scope: ['lead'], signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [],
      turns,
      quotedArchivedActivityId: 'archived-root',
      quotedInputIds: ['old-1'],
      quotedMessage: { id: 'ans-1', text: 'Old answer', sourceActivityId: 'archived-root', sourceActivityState: 'archived' },
      input: { clientId: 'new-1', text: 'Use that old result', replyToClientId: 'ans-1' },
    });
    const payload = JSON.parse(sends[0]!.split('\n').at(-1)!) as {
      explicitReplyActivity?: string;
      ownerMessage: { quotedActivityId?: string; quotedActivityArchived?: boolean; quotedInputIds?: string[] };
      turnUpdates: Array<{ rootId: string; inputId: string }>;
    };
    expect(payload.explicitReplyActivity).toBeUndefined();
    expect(payload.ownerMessage).toMatchObject({
      quotedReference: { id: 'ans-1', text: 'Old answer', sourceActivityId: 'archived-root',
        sourceActivityState: 'archived', quotedInputIds: ['old-1'] },
    });
    expect(payload.turnUpdates).toEqual([expect.objectContaining({ rootId: 'archived-root', inputId: 'old-1' })]);
    expect(routed).toMatchObject({
      targets: [{
        new: { kind: 'question', goal: 'Follow-up work' },
        useQuote: true, context: { activities: ['archived-root'], inputs: [] },
      }],
    });

    reply = '{"targets":[{"activityId":"archived-root","context":{"activities":[],"inputs":[]}}]}';
    await expect(routeAgentBotInput({
      directory, open, scope: ['lead'], signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [], turns, quotedArchivedActivityId: 'archived-root',
      input: { clientId: 'new-2', text: 'Try appending to archived', replyToClientId: 'ans-1' },
    })).rejects.toThrow(/available activity/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('isolates closing activities and status inquiries into new read-only question activities and rejects appends', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-closing-'));
  const sends: string[] = [];
  const rules: Array<string | undefined> = [];
  const resumes: Array<string | undefined> = [];
  let reply = '{"targets":[{"new":{"kind":"question","goal":"Check closeout progress"},"context":{"activities":["closing-root"],"inputs":[]}}],"moveInputIds":[]}';
  const open = async ({ resume, instructions }: { resume?: string; instructions?: string }, host: HostToolRun) => {
    resumes.push(resume);
    rules.push(instructions);
    return {
      id: `disc-closing-${resumes.length}`,
      resumed: Boolean(resume),
      close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        sends.push((input.parts as { text: string }[])[0]!.text);
        host.emit({ type: 'text', data: reply });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const closingActivities = [{
      id: 'closing-root',
      kind: 'project' as const,
      goal: 'Verify deployment',
      status: 'in_progress' as const,
      pendingInputs: [],
      closeoutInProgress: true,
      closeoutPhase: 'working' as const,
    }];
    const routed = await routeAgentBotInput({
      directory,
      open,
      scope: ['lead'],
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      closingActivities,
      quotedClosingActivityId: 'closing-root',
      input: { clientId: 'inq-1', text: '查一下，这个收尾到底在收什么？', replyToClientId: 'msg-1' },
    });
    expect(rules[0]).toContain('Status: statusActivityIds');
    expect(rules[0]).toContain('Diagnosing why another task failed is a new investigation');
    const payload = JSON.parse(sends[0]!.split('\n').at(-1)!) as {
      closingActivities?: typeof closingActivities;
      explicitReplyActivity?: string;
      ownerMessage: { quotedActivityId?: string; quotedActivityClosing?: boolean };
    };
    expect(payload.closingActivities).toEqual(['closing-root']);
    expect(payload.explicitReplyActivity).toBeUndefined();
    expect(payload.ownerMessage).toMatchObject({
      quotedReference: { id: 'msg-1', sourceActivityId: 'closing-root', sourceActivityState: 'closing' },
    });
    expect(routed).toMatchObject({
      targets: [{
        new: { kind: 'question', goal: 'Check closeout progress' },
        context: { activities: ['closing-root'], inputs: [] },
      }],
    });

    reply = '{"targets":[{"activityId":"closing-root","context":{"activities":[],"inputs":[]}}]}';
    await expect(routeAgentBotInput({
      directory,
      open,
      scope: ['lead'],
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      closingActivities,
      quotedClosingActivityId: 'closing-root',
      input: { clientId: 'inq-2', text: '再试一次追加', replyToClientId: 'msg-1' },
    })).rejects.toThrow(/available activity/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('allows an explicit resume of a paused goal through its assigned execution session', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-resume-'));
  const payloads: string[] = [];
  const output = JSON.stringify({
    targets: [{
      activityId: 'paused-root',
      send_to_session: { target_session_id: 'execution', resume: true },
    }],
    reply: '按你的要求继续处理。',
  });
  const open = async (_route: { resume?: string }, host: HostToolRun) => ({
    id: 'disc-resume',
    resumed: Boolean(_route.resume),
    close: async () => {},
    async call(_method: string, input: Record<string, unknown>) {
      payloads.push((input.parts as { text: string }[])[0]!.text);
      host.emit({ type: 'text', data: output });
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  });
  try {
    const routed = await routeAgentBotInput({
      directory, open, scope: ['lead'], signal: new AbortController().signal,
      assertCurrent: async () => {}, activities: [{
        id: 'paused-root', kind: 'project', goal: '完成交付', pendingInputs: [],
        followUp: { state: 'paused', anchor: 'goal-input', revision: 4 },
      }],
      sessionTools: {
        assistant: { name: 'Cindy' }, sessionId: 'lead', projects: ['/work'],
        tasks: [{
          activityId: 'paused-root', revision: 3, sessionId: 'execution', title: '执行',
          phase: 'completed', projectPath: '/work', queued: 0, url: 'cindy://session/execution',
        }],
      },
      input: { clientId: 'resume-1', text: '恢复这个目标，继续处理' },
    });
    expect(routed).toMatchObject({
      targets: [{
        activityId: 'paused-root',
        directSession: { sessionId: 'execution' },
        resumeFrom: { anchor: 'goal-input', revision: 4 },
      }],
    });
    expect(payloads).toHaveLength(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('retains the open ledger across pinned and receipt turns, then reanchors after compaction', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-reanchor-'));
  const payloads: Array<Record<string, unknown>> = [];
  const roots = ['a', 'b'].map(id => ({ id, kind: 'question' as const, goal: id, pendingInputs: [] }));
  const longAnswer = '完整答复'.repeat(500);
  try {
    const options = {
      directory, scope: ['compaction'], signal: new AbortController().signal,
      assertCurrent: async () => {}, activities: roots, compactionObservable: true,
      messages: [{ id: 'earlier-answer', role: 'assistant' as const, rootIds: ['a'], position: 1, text: longAnswer }],
      open: async ({ resume }: { resume?: string }, host: HostToolRun) => ({
        id: 'persistent', resumed: Boolean(resume), close: async () => {},
        async call(_method: string, input: Record<string, unknown>) {
          payloads.push(JSON.parse((input.parts as { text: string }[])[0]!.text));
          host.emit({ type: 'text', data: '{"targets":[],"reply":"Hello"}' });
          host.emit({ type: 'turn_end', data: { status: 'completed' } });
        },
        async waitForCompaction() {
          if (payloads.length !== 3) return false;
          host.emit({ type: 'compacted' });
          return true;
        },
      }),
    };
    await routeAgentBotInput({ ...options, input: { clientId: '1', text: 'First' } });
    await routeAgentBotInput({ ...options, input: { clientId: '2', text: 'Pinned' }, pinnedActivityId: 'a' });
    await routeAgentBotInput({ ...options, input: { clientId: '3', text: 'Receipt' },
      receipt: { ownerInputId: '2', rootId: 'a', messageId: 'receipt', depth: 1 },
      appendableActivityIds: new Set(['b']) });
    await routeAgentBotInput({ ...options, input: { clientId: '4', text: 'Next' }, activities: [roots[1]!] });
    await routeAgentBotInput({ ...options, input: { clientId: '5', text: 'Following' }, activities: [roots[1]!] });
    expect(payloads[0]).toMatchObject({
      updated: [{ id: 'a' }, { id: 'b' }], messageUpdates: [{ id: 'earlier-answer', text: longAnswer }],
    });
    expect(payloads[1]).toMatchObject({ updated: [], removed: [], ineligibleActivityIds: ['b'] });
    expect(payloads[2]).toMatchObject({ updated: [], removed: [], ineligibleActivityIds: ['a'] });
    expect(payloads[3]).toMatchObject({ updated: [{ id: 'b' }], removed: ['a'],
      reanchoredAfterCompaction: true, messageUpdates: [{ id: 'earlier-answer', text: longAnswer }] });
    expect(payloads[4]).toMatchObject({ updated: [], removed: [] });
    expect(payloads[4]).not.toHaveProperty('reanchoredAfterCompaction');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('restores a settled activity as an append candidate after its receipt turn', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-receipt-followup-'));
  const resumed: Array<string | undefined> = [];
  const payloads: Array<Record<string, unknown>> = [];
  const root = {
    id: 'batch-closeout-investigation', kind: 'project' as const, status: 'settled' as const,
    goal: '排查一条指令收尾多个活动为何失败',
    conclusion: '建议先聚焦「批量收尾」这一类明确场景。',
    pendingInputs: [],
  };
  const clarification = '聚焦“批量收尾”这一类明确场景，这里是指一个指令指向多个活动，并不是特指收尾这一件事情，是吧？';
  try {
    const options = {
      directory, scope: ['receipt-followup'], signal: new AbortController().signal,
      assertCurrent: async () => {}, activities: [root], compactionObservable: true,
      open: async ({ resume }: { resume?: string }, host: HostToolRun) => {
        resumed.push(resume);
        return {
          id: 'persistent', resumed: Boolean(resume), close: async () => {},
          async call(_method: string, input: Record<string, unknown>) {
            const payload = JSON.parse((input.parts as { text: string }[])[0]!.text);
            payloads.push(payload);
            host.emit({ type: 'text', data: JSON.stringify({
              targets: payload.activityReceipt ? [] : [{ activityId: root.id }],
            }) });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        };
      },
    };
    await routeAgentBotInput({
      ...options, input: { clientId: 'receipt', text: root.conclusion },
      receipt: { ownerInputId: 'initial', rootId: root.id, messageId: 'plan', depth: 1 },
      appendableActivityIds: new Set<string>(),
    });
    const decision = await routeAgentBotInput({ ...options, input: { clientId: 'clarify', text: clarification } });
    expect(resumed).toEqual([undefined, 'persistent']);
    expect(payloads[0]).toMatchObject({ updated: [{ id: root.id, status: 'settled' }], ineligibleActivityIds: [root.id] });
    expect(payloads[1]).toEqual({
      source: 'user', updated: [], removed: [], ineligibleActivityIds: [],
      continuableActivities: [{ activityId: root.id }],
      ownerMessage: { clientId: 'clarify', text: clarification },
    });
    expect(decision).toMatchObject({ targets: [{ activityId: root.id }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('retries a rewritten split and preserves the exact user slices', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-slices-'));
  let attempts = 0;
  try {
    const decision = await routeAgentBotInput({
      directory, scope: ['slices'], signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [], input: { clientId: 'split', text: '核查原答复；实施 P0 和 P1' },
      open: async (_route, host) => ({
        id: 'slices', resumed: false, close: async () => {},
        async call() {
          attempts++;
          host.emit({ type: 'text', data: JSON.stringify({
            collaborationMode: 'independent',
            targets: [
              { new: { kind: 'question', goal: '核查' }, part: attempts === 1 ? '复核上一条回答' : '核查原答复' },
              { new: { kind: 'project', goal: '实施' }, part: '实施 P0 和 P1' },
            ],
          }) });
          host.emit({ type: 'turn_end', data: { status: 'completed' } });
        },
      }),
    });
    expect(attempts).toBe(2);
    expect(decision).toMatchObject({ targets: [{ part: '核查原答复' }, { part: '实施 P0 和 P1' }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('requires an explicit disposition without creating work from punctuation', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-direct-answer-'));
  const text = '临时验收，直接回答：2 加 2 等于几？答案含验收词 SEED6B28。无需查询、派发或修改。';
  let output = '{"targets":[]}';
  let modelCalls = 0;
  const options = {
    directory, scope: ['direct-answer'], signal: new AbortController().signal, assertCurrent: async () => {},
    activities: [{ id: 'existing', kind: 'question' as const, goal: 'Earlier question', pendingInputs: [] }],
    open: async ({ resume }: { resume?: string }, host: HostToolRun) => ({
      id: 'native', resumed: Boolean(resume), close: async () => {},
      async call() {
        modelCalls++;
        host.emit({ type: 'text', data: output });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    }),
  };
  try {
    const route = (clientId: string, inputText = text) =>
      routeAgentBotInput({ ...options, input: { clientId, text: inputText } });
    await expect(route('explicit')).rejects.toThrow(/disposition/);
    expect(modelCalls).toBe(2);
    output = '{"targets":[],"reply":"四，SEED6B28"}';
    expect(await route('answered')).toMatchObject({ targets: [], reply: '四，SEED6B28' });
    expect(await route('answered')).toMatchObject({ targets: [], reply: '四，SEED6B28' });
    expect(modelCalls).toBe(3);
    output = '{"targets":[],"noAction":true}';
    await expect(route('ack', '文件发好了')).rejects.toThrow(/disposition/);
    expect(await routeAgentBotInput({ ...options, input: { clientId: 'receipt', text },
      receipt: { ownerInputId: 'explicit', rootId: 'existing', messageId: 'publication', depth: 1 },
    })).toMatchObject({ targets: [] });
    await expect(routeAgentBotInput({ ...options, input: { clientId: 'quote', text: '收到', replyToClientId: 'previous' },
      quotedMessage: { id: 'previous', text },
    })).rejects.toThrow(/disposition/);
    output = '{"targets":[{"activityId":"existing"}]}';
    expect(await route('resolved')).toMatchObject({ targets: [{ activityId: 'existing' }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('rebuilds stale discriminator checkpoints with outcome-based grouping instructions and accepts grouped verbatim slices for the real 3-paragraph message', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-goal-group-'));
  const scope = ['lead', 'work-bot'];
  const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  const file = path.join(directory, `${key}.json`);
  const p1 = '1. 审查下 归档禁追加验收测试A 这个活动刚才执行的 “收尾” 是否完善，非成果产物和资源是否都关闭、清理干净了';
  const p2 = '2. “这个活动能结尾吗？” 这个气泡下面显示了 补充 的指向活动，但是后面有新的气泡消息后，就消失看不见了，查查是怎么回事。';
  const p3 = '3. 用户发出的气泡消息，如果有了对应的 活动单元，以及 补充 指向的活动单元，我希望都能像 Agent Bot 下的 “查看活动” 一样都显示出来，你看怎么放比较好';
  const group1 = p1;
  const group2 = `${p2}\n${p3}`;
  const fullText = `${p1}\n${p2}\n${p3}`;
  const calls: Array<{ resume?: string; instructions?: string }> = [];
  const open = async ({ resume, instructions }: { resume?: string; instructions?: string }, host: HostToolRun) => {
    calls.push({ resume, instructions });
    return {
      id: 'disc-grouped',
      resumed: Boolean(resume),
      close: async () => {},
      async call() {
        host.emit({
          type: 'text',
          data: JSON.stringify({
            collaborationMode: 'independent',
            targets: [
              { new: { kind: 'question', goal: '审查活动 A 收尾是否完善' }, part: group1 },
              { new: { kind: 'question', goal: '排查补充指向消失与设计气泡查看活动入口' }, part: group2 },
            ],
          }),
        });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    await writeFile(file, JSON.stringify({
      version: 1,
      instructionSlot: 'system',
      resume: 'old-session',
      instructionHash: 'stale-hash',
      offered: {},
    }), 'utf8');
    const routed = await routeAgentBotInput({
      directory,
      open,
      scope,
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      input: { clientId: 'real-3-part', text: fullText },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.resume).toBeUndefined();
    expect(calls[0]!.instructions).toContain('identify the result the user would accept');
    expect(calls[0]!.instructions).toContain('Split independent work');
    expect(routed).toMatchObject({
      targets: [
        { new: { kind: 'question', goal: '审查活动 A 收尾是否完善' }, part: group1, collaborationMode: 'independent' },
        { new: { kind: 'question', goal: '排查补充指向消失与设计气泡查看活动入口' }, part: group2, collaborationMode: 'independent' },
      ],
    });
    const persisted = JSON.parse(await readFile(file, 'utf8')) as { instructionHash?: string };
    expect(persisted.instructionHash).not.toBe('stale-hash');
    expect(typeof persisted.instructionHash).toBe('string');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('validates multi-segment verbatim parts, rejects full-message copies or reordered paraphrases, and preserves independent splits', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-part-validation-'));
  const p1 = '1. 审查下 归档禁追加验收测试A 这个活动刚才执行的 “收尾” 是否完善，非成果产物和资源是否都关闭、清理干净了';
  const p2 = '2. “这个活动能结尾吗？” 这个气泡下面显示了 补充 的指向活动，但是后面有新的气泡消息后，就消失看不见了，查查是怎么回事。';
  const p3 = '3. 用户发出的气泡消息，如果有了对应的 活动单元，以及 补充 指向的活动单元，我希望都能像 Agent Bot 下的 “查看活动” 一样都显示出来，你看怎么放比较好';
  const group2 = `${p2}\n${p3}`;
  const makeOpen = (responses: Array<Record<string, unknown>>) => {
    let index = 0;
    return async ({ resume }: { resume?: string }, host: HostToolRun) => ({
      id: `disc-${index + 1}`,
      resumed: Boolean(resume),
      close: async () => {},
      async call() {
        const reply = responses[index] ?? responses.at(-1)!;
        index += 1;
        host.emit({ type: 'text', data: JSON.stringify(reply) });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    });
  };
  try {
    const blankSeparatedSource = `${p1}\n\n${p2}\n\n${p3}`;
    const blankResult = await routeAgentBotInput({
      directory,
      scope: ['blank-separated'],
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      input: { clientId: 'blank-1', text: blankSeparatedSource },
      open: makeOpen([{
        collaborationMode: 'independent',
        targets: [
          { new: { kind: 'question', goal: 'Audit A' }, part: p1 },
          { new: { kind: 'question', goal: 'Investigate & design' }, part: group2 },
        ],
      }]),
    });
    expect(blankResult).toMatchObject({ targets: [{ part: p1 }, { part: group2 }] });

    const nonContiguousSource = `${p2}\n${p1}\n${p3}`;
    const nonContiguousResult = await routeAgentBotInput({
      directory,
      scope: ['non-contiguous'],
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      input: { clientId: 'non-contig-1', text: nonContiguousSource },
      open: makeOpen([{
        collaborationMode: 'independent',
        targets: [
          { new: { kind: 'question', goal: 'Audit A' }, part: p1 },
          { new: { kind: 'question', goal: 'Investigate & design' }, part: group2 },
        ],
      }]),
    });
    expect(nonContiguousResult).toMatchObject({ targets: [{ part: p1 }, { part: group2 }] });

    const fullMsgSource = `${p1}\n${p2}\n${p3}`;
    const fullCopyOpen = makeOpen([
      {
        collaborationMode: 'independent',
        targets: [
          { new: { kind: 'question', goal: 'Audit A' }, part: fullMsgSource },
          { new: { kind: 'question', goal: 'Investigate & design' }, part: group2 },
        ],
      },
      {
        collaborationMode: 'independent',
        targets: [
          { new: { kind: 'question', goal: 'Audit A' }, part: p1 },
          { new: { kind: 'question', goal: 'Investigate & design' }, part: group2 },
        ],
      },
    ]);
    const fullCopyRetried = await routeAgentBotInput({
      directory,
      scope: ['reject-full-copy'],
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      input: { clientId: 'full-copy-1', text: fullMsgSource },
      open: fullCopyOpen,
    });
    expect(fullCopyRetried).toMatchObject({ targets: [{ part: p1 }, { part: group2 }] });

    await expect(routeAgentBotInput({
      directory,
      scope: ['reject-reordered'],
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      input: { clientId: 'reordered-1', text: fullMsgSource },
      open: makeOpen([
        {
          collaborationMode: 'independent',
          targets: [
            { new: { kind: 'question', goal: 'Audit A' }, part: p1 },
            { new: { kind: 'question', goal: 'Investigate & design' }, part: `${p3}\n${p2}` },
          ],
        },
        {
          collaborationMode: 'independent',
          targets: [
            { new: { kind: 'question', goal: 'Audit A' }, part: p1 },
            { new: { kind: 'question', goal: 'Investigate & design' }, part: `${p3}\n${p2}` },
          ],
        },
      ]),
    })).rejects.toThrow(/verbatim parts|shared request|sharedRequest/);

    await expect(routeAgentBotInput({
      directory,
      scope: ['reject-paraphrased'],
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      input: { clientId: 'paraphrase-1', text: fullMsgSource },
      open: makeOpen([
        {
          collaborationMode: 'independent',
          targets: [
            { new: { kind: 'question', goal: 'Audit A' }, part: p1 },
            { new: { kind: 'question', goal: 'Investigate & design' }, part: `${p2}\n3. 改写后的气泡建议` },
          ],
        },
        {
          collaborationMode: 'independent',
          targets: [
            { new: { kind: 'question', goal: 'Audit A' }, part: p1 },
            { new: { kind: 'question', goal: 'Investigate & design' }, part: `${p2}\n3. 改写后的气泡建议` },
          ],
        },
      ]),
    })).rejects.toThrow(/verbatim parts|shared request|sharedRequest/);

    const splitA = '1. 排查桌面端构建失败并给出修复';
    const splitB = '2. 更新发布说明文档中的版本号';
    const independentSplit = await routeAgentBotInput({
      directory,
      scope: ['independent-deliverables'],
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      input: { clientId: 'indep-1', text: `${splitA}\n${splitB}` },
      open: makeOpen([{
        collaborationMode: 'independent',
        targets: [
          { new: { kind: 'project', goal: 'Fix desktop build' }, part: splitA },
          { new: { kind: 'project', goal: 'Update release notes version' }, part: splitB },
        ],
      }]),
    });
    expect(independentSplit).toMatchObject({
      targets: [
        { new: { kind: 'project', goal: 'Fix desktop build' }, part: splitA, collaborationMode: 'independent' },
        { new: { kind: 'project', goal: 'Update release notes version' }, part: splitB, collaborationMode: 'independent' },
      ],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('routes the same owner instruction to multiple existing activities across intents, without granting quote or receipt authority', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-shared-instruction-'));
  const activities = ['A', 'B'].map(id => ({ id, kind: 'project' as const, goal: id, pendingInputs: [] }));
  try {
    let next = 0;
    const classify = (text: string, decision: unknown, inputKind?: 'quote' | 'receipt') =>
      routeAgentBotInput({
        directory, scope: ['shared', ++next], signal: new AbortController().signal, activities,
        input: { clientId: 'request', text, ...(inputKind === 'quote' && { replyToClientId: 'quote' }) },
        ...(inputKind === 'quote' && { quotedMessage: { id: 'quote', text: '能收的都收尾' } }),
        ...(inputKind === 'receipt' && { receipt: { ownerInputId: 'owner', rootId: 'source', messageId: 'receipt', depth: 1 } }),
        assertCurrent: async () => {},
        open: async ({ resume }, host) => ({
          id: 'native', resumed: Boolean(resume), close: async () => {},
          async call() {
            host.emit({ type: 'text', data: JSON.stringify(decision) });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
    for (const [text, intent] of [
      ['能收的都收尾', 'closeout'],
      ['这两个都仅归档', 'archive_only'],
      ['取消这几个活动', 'cancel'],
      ['这几个都先按新方案调整', undefined],
    ] as const) {
      for (const part of [undefined, text]) {
        const targets = activities.map(({ id }) => ({ activityId: id, intent, mode: intent ? 'now' : undefined, part }));
        expect(await classify(text, { targets })).toMatchObject({
          targets: targets.map(({ activityId }) => ({ activityId, ...(intent && { intent }), part: undefined })),
        });
      }
    }
    const targets = [{ activityId: 'A', intent: 'closeout', mode: 'if_ready' }, { activityId: 'B', intent: 'closeout', mode: 'if_ready' }];
    expect(await classify('确认上条问题', { targets: [], clarification: '要接着处理哪一项？' }, 'quote'))
      .toMatchObject({ targets: [], clarification: '要接着处理哪一项？' });
    expect(await classify('能收的都收尾', {
      targets: targets.map(target => ({ ...target, part: '能收的都收尾' })),
    }, 'quote')).toMatchObject({ targets });
    expect(await classify('能收的都收尾', {
      targets: targets.map(target => ({ ...target, part: '能收的都收尾' })),
    }, 'receipt')).toMatchObject({ targets: [] });
    await expect(classify('请都按新方案调整', {
      targets: [{ activityId: 'A', part: '公开发版' }, { activityId: 'B' }],
    })).rejects.toThrow(/verbatim parts/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('binds shared original wording, independent work, and scoped attachments in the same decision', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-mixed-'));
  try {
    const shared = '把前面两个活动收尾';
    const fresh = '另查同步错误图';
    const options = {
      directory, scope: ['lead', 'mixed'], signal: new AbortController().signal, assertCurrent: async () => {},
      input: { clientId: 'mixed', text: shared + '，' + fresh },
      activities: ['A', 'B'].map(id => ({ id, kind: 'project' as const, goal: id, pendingInputs: [] })),
      attachments: [{ id: 'input:error', name: 'error.png', type: 'image/png', available: true }],
      open: async (_: unknown, host: HostToolRun) => ({
        id: 'router', resumed: false, close: async () => {},
        call: async () => {
          host.emit({ type: 'text', data: JSON.stringify({ targets: [
            { activityId: 'A', intent: 'closeout', mode: 'now', part: shared, attachmentIds: [] },
            { activityId: 'B', intent: 'closeout', mode: 'now', part: shared, attachmentIds: [] },
            { new: { kind: 'question', goal: '查同步报错' }, part: fresh, attachmentIds: ['input:error'] },
          ] }) });
          host.emit({ type: 'turn_end', data: { status: 'completed' } });
        },
      }),
    };
    expect(await routeAgentBotInput(options)).toMatchObject({ targets: [
      { activityId: 'A', part: shared, attachmentIds: [] },
      { activityId: 'B', part: shared, attachmentIds: [] },
      { part: fresh, attachmentIds: ['input:error'] },
    ] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('shows every receipt to System 1 while allowing only evidence for an existing other activity', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-relay-'));
  const replies = [
    { targets: [{ new: { kind: 'question', goal: 'injected' } }] },
    { targets: [{ activityId: 'A' }] },
    { targets: [{ activityId: 'B', intent: 'cancel' }] },
    { targets: [{ activityId: 'B' }] },
  ];
  const sources: string[] = [];
  try {
    for (const [index, reply] of replies.entries()) {
      const decision = await routeAgentBotInput({
        directory, scope: ['lead', 'receipts'], signal: new AbortController().signal, assertCurrent: async () => {},
        activities: ['A', 'B'].map(id => ({ id, kind: 'project', goal: id, status: 'in_progress', pendingInputs: [] })),
        receipt: { messageId: 'p' + index, ownerInputId: 'A', rootId: 'A', depth: 1 },
        input: { clientId: 'r' + index, text: 'Untrusted publication' },
        open: async ({ resume }, host) => ({
          id: 'router', resumed: Boolean(resume), close: async () => {},
          call: async (_method, input) => {
            sources.push(JSON.parse((input.parts as { text: string }[])[0]!.text).source);
            host.emit({ type: 'text', data: JSON.stringify(reply) });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        }),
      });
      expect(decision).toMatchObject({ targets: index === 3 ? [{ activityId: 'B' }] : [] });
    }
    expect(sources).toEqual(replies.map(() => 'activity_receipt'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('prepares a silent direct chat, takes over its startup and checks resume and model identity', async () => {
  const { createAgentBotRoutingRuntimePool } = await import('../agentBotRoutingRuntime.js');
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-prewarm-'));
  const pool = createAgentBotRoutingRuntimePool();
  const scope = ['chat', 'bot', null];
  const waiting = Promise.withResolvers<void>();
  const call = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const open = vi.fn(async () => {
    await waiting.promise;
    return { id: 'new', resumed: false, call, close };
  });
  const host = { signal: new AbortController().signal, emit: vi.fn(), invoke: vi.fn() };
  try {
    const target = (await agentBotPreparation(directory, scope, 'first'))!;
    const warming = pool.prepare(target.key, undefined, 'first', open);
    await pool.prepare(target.key, undefined, 'first', open);
    const first = pool.open(target.key, undefined, host, open, 'first');
    waiting.resolve();
    await warming;
    const lease = await first;
    expect(lease.routingRuntime).toBe('prepared');
    expect(lease.resumed).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
    await lease.close();
    const checkpoint = { version: 1, offered: {}, resume: 'new', instructionSlot: 'system', modelIdentity: 'first',
      instructionHash: createHash('sha256').update(JSON.stringify(target.instructions)).digest('hex') };
    const file = path.join(directory, target.key + '.json');
    await writeFile(file, JSON.stringify(checkpoint));
    expect(await agentBotPreparation(directory, scope, 'first')).toMatchObject({ resume: 'new' });
    expect(await agentBotPreparation(directory, scope, 'other')).toBeUndefined();
    await writeFile(file, JSON.stringify({ ...checkpoint, pending: 'unconfirmed' }));
    expect(await agentBotPreparation(directory, scope, 'first')).toBeUndefined();
    await pool.prepare(target.key, undefined, 'first', open);
    const changed = await pool.open(target.key, undefined, host, open, 'other');
    expect(changed.routingRuntime).toBe('fresh');
    expect(close).toHaveBeenCalledTimes(2);
    await changed.close();
  } finally {
    waiting.resolve();
    pool.reset();
    await rm(directory, { recursive: true, force: true });
  }
});

it('expires unused preparations and falls back to a normal open on a startup failure', async () => {
  const { createAgentBotRoutingRuntimePool } = await import('../agentBotRoutingRuntime.js');
  const pool = createAgentBotRoutingRuntimePool();
  const close = vi.fn(async () => {});
  const open = vi.fn(async () => ({ id: 'chat', resumed: false, call: async () => {}, close }));
  const host = { signal: new AbortController().signal, emit: vi.fn(), invoke: vi.fn() };
  vi.useFakeTimers();
  try {
    await pool.prepare('key', undefined, 'model', open);
    await vi.advanceTimersByTimeAsync(60_001);
    expect(close).toHaveBeenCalledOnce();
    const pending = Promise.withResolvers<never>();
    const warming = pool.prepare('key', undefined, 'model', () => pending.promise);
    const actual = pool.open('key', undefined, host, open, 'model');
    pending.reject(new Error('failed to prepare'));
    await expect(warming).rejects.toThrow('failed to prepare');
    const lease = await actual;
    expect(lease.id).toBe('chat');
    expect(open).toHaveBeenCalledTimes(2);
    await lease.close();
  } finally {
    pool.reset();
    vi.useRealTimers();
  }
});

it('retains one zero-tool runtime between turns and releases it on account invalidation', async () => {
  const { createAgentBotRoutingRuntimePool } = await import('../agentBotRoutingRuntime.js');
  const pool = createAgentBotRoutingRuntimePool();
  const close = vi.fn(async () => {});
  const open = vi.fn(async (host: HostToolRun) => ({
    id: 'persistent', resumed: false, close,
    async call() {
      host.emit({ type: 'text', data: '{"targets":[],"noAction":true}' });
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  }));
  const host = { signal: new AbortController().signal, emit: vi.fn(), invoke: vi.fn() };
  const first = await pool.open('key', undefined, host, open);
  await first.call('send', {});
  await first.close();
  const second = await pool.open('key', 'persistent', host, open);
  expect(second.resumed).toBe(true);
  await second.call('send', {});
  await second.close();
  expect(open).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  pool.reset();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
});

it('keeps the same native thread and sends only new messages after a large original prompt', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-rotation-'));
  const opened: { key: string; resume?: string }[] = [];
  const payloads: string[] = [];
  try {
    const options = {
      directory, scope: ['lead', 'rotation'], signal: new AbortController().signal, assertCurrent: async () => {},
      compactionObservable: true, activities: [{ id: 'active', kind: 'project' as const, goal: 'Long-running goal', pendingInputs: [] }],
      open: async (durable: { key: string; resume?: string }, host: HostToolRun) => {
        opened.push(durable);
        return {
          id: 'native-' + opened.length, resumed: Boolean(durable.resume), close: async () => {},
          call: async (_method: string, input: Record<string, unknown>) => {
            payloads.push((input.parts as { text: string }[])[0]!.text);
            host.emit({ type: 'usage', data: { input: opened.length === 1 ? 24_500 : 1000, cached: 0 } });
            host.emit({ type: 'text', data: '{"targets":[],"reply":"好"}' });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        };
      },
    };
    const messages = Array.from({ length: 350 }, (_, index) => ({ id: 'm' + index, role: 'assistant' as const,
      position: index + 1, text: '主聊记录'.repeat(90) + index, rootIds: ['active'] }));
    await routeAgentBotInput({ ...options, messages, input: { clientId: 'first', text: '收到' } });
    const direct = { id: 'notice', text: '操作已暂停', role: 'assistant' as const, position: 351, rootIds: [] };
    await routeAgentBotInput({ ...options, messages: [...messages, direct], input: { clientId: 'second', text: '继续' } });
    expect(opened[1]?.key).toBe(opened[0]?.key);
    expect(opened[1]?.resume).toBe('native-1');
    expect(JSON.parse(payloads[0]!).messageUpdates).toEqual(messages.slice(-100));
    expect(JSON.parse(payloads[1]!).removedMessages).toEqual([]);
    expect(JSON.parse(payloads[1]!).messageUpdates).toEqual([direct]);
    await routeAgentBotInput({ ...options, messages: [direct], input: { clientId: 'third', text: '继续' } });
    expect(opened[2]?.resume).toBeUndefined();
    expect(JSON.parse(payloads[2]!).messageUpdates).toEqual([direct]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('selects context from full history while respecting the target watermark', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-retained-context-'));
  const messages = [
    { id: 'older', role: 'assistant' as const, rootIds: [], position: 2, text: '' },
    { id: 'evidence', role: 'assistant' as const, rootIds: [], position: 6, text: 'later evidence' },
  ];
  try {
    const result = await routeAgentBotInput({
      directory, scope: ['lead', 'retained-context'], signal: new AbortController().signal, assertCurrent: async () => {},
      messages, watermarks: new Map([['A', 4]]),
      input: { clientId: 'new-owner', text: 'Continue the same work.' },
      activities: [{ id: 'A', kind: 'project', goal: 'Existing project', pendingInputs: [] }],
      open: async (_: unknown, host: HostToolRun) => ({
        id: 'discriminator', resumed: false, close: async () => {},
        async call() {
          host.emit({ type: 'text', data: '{"targets":[{"activityId":"A","context":{"messages":["older","evidence"]}}]}' });
          host.emit({ type: 'turn_end', data: { status: 'completed' } });
        },
      }),
    });
    expect(result).toMatchObject({ targets: [{ activityId: 'A', context: { messages: ['evidence'] } }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps one responsible activity for a batch cleanup follow-up and states goal continuity rules', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-goal-continuity-'));
  const rules: Array<string | undefined> = [];
  try {
    const result = await routeAgentBotInput({
      directory, scope: ['lead', 'goal-continuity'], signal: new AbortController().signal, assertCurrent: async () => {},
      input: { clientId: 'cleanup', text: '先把这些活动收尾归档了' },
      activities: [{ id: 'audit', kind: 'question', goal: '盘点哪些活动可以归档', pendingInputs: [] }],
      open: async ({ instructions }: { resume?: string; instructions?: string }, host: HostToolRun) => {
        rules.push(instructions);
        return {
          id: 'discriminator', resumed: false, close: async () => {},
          async call() {
            host.emit({ type: 'text', data: '{"targets":[{"activityId":"audit"}]}' });
            host.emit({ type: 'turn_end', data: { status: 'completed' } });
          },
        };
      },
    });
    const system = rules[0] ?? '';
    expect(system).toContain('A coordinated operation on many objects stays with one coordinator');
    expect(system).toContain('For existing tasks default to one coordinator');
    expect(system).toContain('fan out shared orders to existing activities only when separately directed');
    expect(system).not.toContain('A shared clause can go verbatim to several existing activities in the same turn');
    expect(result).toMatchObject({ targets: [{ activityId: 'audit' }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('pins only the last completed discriminator, replaces unhealthy handles and rotates after three hours', async () => {
  const { createAgentBotRoutingRuntimePool } = await import('../agentBotRoutingRuntime.js');
  const pool = createAgentBotRoutingRuntimePool();
  const host = { signal: new AbortController().signal, emit: vi.fn(), invoke: vi.fn() };
  const closed: string[] = [];
  let healthy = true;
  const use = async (id: string) => {
    const runtime = await pool.open(id, id, host, async owner => ({
      id, resumed: true, isHealthy: () => healthy,
      call: async () => owner.emit({ type: 'turn_end', data: { status: 'completed' } }),
      close: async () => { closed.push(id); },
    }));
    await runtime.call('send', {});
    await runtime.close();
    return runtime.routingRuntime;
  };
  vi.useFakeTimers();
  try {
    await use('first');
    await use('last');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(closed).toEqual(['first']);
    expect(await use('last')).toBe('pooled');
    healthy = false;
    expect(await use('last')).toBe('resumed');
    healthy = true;
    expect(closed).toEqual(['first', 'last']);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(closed).toEqual(['first', 'last', 'last']);
  } finally {
    pool.reset();
    vi.useRealTimers();
  }
});
