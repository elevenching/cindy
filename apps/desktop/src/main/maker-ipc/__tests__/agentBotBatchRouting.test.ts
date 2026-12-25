import { readAgentBotGoalLoopDecision } from '../agentBotGoalLoop.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createAgentBotDuplex, type AgentBotDuplexPorts, type AgentBotRoutingInput, type Route } from '../agentBotDuplex.js';
import { failAgentBotRouting, retryAgentBotRouting } from '../agentBotLedger.js';
import { buildDirectEventRules, createDirectReplyPreview, directResultFallbackText, publicReply, selectDirectTasks } from '../agentBotDirect.js';
import { mainChatAssistantInstructions } from '../agent-bot-rules/index.js';
import { AgentBotDecisionProblem } from '../agentBotDecision.js';
import { readGoalCloseoutDecision } from '../agentBotGoalReview.js';
import { AgentBotModelSwitchUnavailable, AgentBotRoutingUnavailable, createAgentBotRoutingRuntimePool } from '../agentBotRoutingRuntime.js';
import { readParallelBuddyMeta, type ParallelBuddyMeta } from '../../../shared/buddyParallelDm.js';
import { routeAgentBotBatch, routeAgentBotInput, type AgentBotRoutingOptions } from '../agentBotRoutingHistory.js';
import { beginAgentBotCacheDiagnostic, clearAgentBotCacheDiagnostics, observeAgentBotCacheRequest } from '../../maker-host/agent-bot-cache-diagnostics.js';

it('bounds queue probes on large histories and keeps requested older tasks without bypassing ownership', () => {
  const rows = Array.from({ length: 10000 }, (_, i) => ({ sessionId: 's' + i, rootId: 'r' + i }));
  const current = new Map(rows.map(row => [row.rootId, true]));
  const status = new Map(rows.map(row => [row.sessionId, 'active']));
  status.delete('s9999');
  current.delete('r9998');
  status.set('s9997', 'archived');
  const latest = { ...rows[10]! };
  const build = vi.fn(({ project }) => project.sessionId);
  const tasks = selectDirectTasks([...rows, latest], status, current, new Set(), new Set(['r1', 'r9999', 'r9998']));
  expect(tasks.map(build)).toEqual(['s1', 's10', ...Array.from({ length: 78 }, (_, i) => 's' + (9996 - i))]);
  expect(build).toHaveBeenCalledTimes(80);
  expect(tasks[1]?.project).toBe(latest);
});

it('keeps restored history behind open tasks and uses only the latest eligible assignment per session', () => {
  const rows = ['open', 'old', 'new', 'closed', 'archived'].map((rootId, i) => ({
    rootId, sessionId: i === 1 ? 'new' : rootId,
  }));
  const current = new Map(rows.slice(0, 4).map(row => [row.rootId, true]));
  const status = new Map(rows.map(row => [row.sessionId, row.sessionId === 'closed' ? 'archived' : 'active']));
  const tasks = selectDirectTasks(rows, status, current, new Set(['archived']), new Set());
  expect(tasks.map(({ project, archived }) => [project.rootId, archived])).toEqual([
    ['new', false], ['open', false], ['archived', true], ['closed', true],
  ]);
});

it('uses a formal direct conclusion before visible execution text in the fallback', () => {
  expect(directResultFallbackText({
    conclusion: '目标已经完成，验证通过。',
    unverifiedAnswer: '请提供需要修复的原始 JSON。',
    evidence: '旧的执行证据',
  }, '暂无法确认这次执行的结果。')).toBe('目标已经完成，验证通过。');
  expect(directResultFallbackText({
    unverifiedAnswer: '执行会话最后答复',
  }, '暂无法确认这次执行的结果。')).toBe('执行会话最后答复');
});

it('accepts a direct natural-text reply without any action block', async () => {
  const f = await classifier('这条消息可以直接回答。');
  await expect(routeAgentBotInput(f.options('reply-only', '解释一下'))).resolves.toMatchObject({
    targets: [], reply: '这条消息可以直接回答。',
  });
});

it('keeps workspace ownership and dispatch receipt limits in the main-chat rules', () => {
  expect(mainChatAssistantInstructions).toContain('Project read-only queries use the selected project workspace without a worktree.');
  expect(mainChatAssistantInstructions).toContain('Persistent changes to code, documents, configuration or rules first determine ownership, then create or reuse an independent worktree and write only there.');
  expect(mainChatAssistantInstructions).toContain('None of these receipts proves completion.');
});

it('keeps the five Agent Bot responsibilities and workspace boundary in the routing rules', () => {
  expect(mainChatAssistantInstructions).toContain('model, assistant rules, goal management, task management through execution sessions, and other tools and skills');
  expect(mainChatAssistantInstructions).toContain('The main-chat workspace is only for conversation and dispatch.');
  expect(mainChatAssistantInstructions).toContain('only the current user instruction defines this execution scope');
  expect(mainChatAssistantInstructions).toContain('Never use the main-chat workspace as a project workspace.');
  expect(mainChatAssistantInstructions).toContain('Never say that work started or finished before the real task receipt says so.');
});

it('loads low-frequency internal event rules only per event', () => {
  expect(mainChatAssistantInstructions).not.toContain('unverifiedAnswer');
  expect(mainChatAssistantInstructions).not.toContain('execution_user_input');
  expect(mainChatAssistantInstructions).not.toContain('Private goal_review');
  expect(buildDirectEventRules({ sources: ['user'], hasBatch: false, hasRepair: false }).join('\n')).toContain('Single-turn response protocol is active');
  expect(buildDirectEventRules({ sources: ['goal_review'], hasBatch: false, hasRepair: false }).join('\n')).toContain('Private goal_review');
  expect(buildDirectEventRules({ sources: ['execution_result'], hasBatch: false, hasRepair: false }).join('\n')).toContain('unverifiedAnswer');
  expect(buildDirectEventRules({ sources: ['activity_receipt'], hasBatch: false, hasRepair: false }).join('\n')).toContain('submit_follow_ups');
  expect(buildDirectEventRules({ sources: ['user'], hasBatch: true, hasRepair: true }).length).toBe(2);
  for (const sources of [
    ['activity_receipt'],
    ['system'],
    ['goal_review'],
    ['execution_result'],
    ['execution_user_input'],
    ['user', 'activity_receipt'],
    ['user', 'system'],
    ['user', 'execution_result'],
    ['user', 'goal_review'],
  ]) {
    expect(buildDirectEventRules({ sources, hasBatch: false, hasRepair: false }).join('\n')).not.toContain('Single-turn response protocol is active');
  }
  expect(buildDirectEventRules({ sources: ['user'], hasBatch: true, hasRepair: false }).join('\n')).not.toContain('Single-turn response protocol is active');
});

function actionsBlock(actions: unknown[], reply = ''): string {
  const fence = '```cindy-actions\n' + JSON.stringify({ actions }) + '\n```';
  return reply ? `${reply}\n${fence}` : fence;
}

function batchBlock(entries: Array<{ event_id: number | string; reply?: string; actions?: unknown[]; superseded_by?: number | string }>): string {
  return actionsBlock(entries.map(entry => ({
    tool: 'batch_decision',
    event_id: entry.event_id,
    ...(entry.reply !== undefined && { reply: entry.reply }),
    actions: entry.actions ?? [],
    ...(entry.superseded_by !== undefined && { superseded_by: entry.superseded_by }),
  })));
}

const directories: string[] = [];
const activities = ['采购', '运输'].map(id => ({ id, kind: 'question' as const, goal: id, pendingInputs: [] }));
const empty = { targets: [], moveInputIds: [] };

afterEach(async () => {
  clearAgentBotCacheDiagnostics();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function classifier(...outputs: unknown[]) {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-batch-'));
  directories.push(directory);
  const calls: string[] = [];
  const prompts: (string | undefined)[] = [];
  const samples: unknown[] = [];
  const options = (clientId: string, text: string, extra: Partial<AgentBotRoutingOptions> = {}): AgentBotRoutingOptions => ({
    directory, scope: ['chat'], activities, input: { clientId, text }, signal: new AbortController().signal,
    assertCurrent: async () => {}, compactionObservable: true,
    messages: [], turns: [], sample: value => samples.push(value),
    open: async ({ resume, instructions }, host) => ({
      id: 'fixture', resumed: Boolean(resume), close: async () => {},
      async call(_method, params) {
        prompts.push(instructions);
        calls.push((params.parts as { text: string }[])[0]!.text);
        const output = outputs.shift() ?? '你好';
        host.emit({ type: 'text', data: typeof output === 'string' ? output : JSON.stringify(output) });
        host.emit({ type: 'usage', data: { input: 25_076, cached: 23_552 } });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    }),
    ...extra,
  });
  return { options, calls, samples, prompts };
}

it('keeps settled activities eligible without repeating their proposals or previous user messages', async () => {
  const activity = { id: 'footer', kind: 'project' as const, goal: '气泡底栏演示', status: 'settled' as const, pendingInputs: [] };
  const source = { id: 'request', position: 1, role: 'user' as const, rootIds: ['footer'], text: '全程只在对话内模拟，不关联真实项目。先给方案。' };
  const proposal = { id: 'plan', position: 2, role: 'assistant' as const, rootIds: ['footer'], text: '底栏示例。'.repeat(430) + '推荐保留已接收，显示简短活动名。' };
  const options = { activities: [activity], messages: [source, proposal], watermarks: new Map([['footer', 1]]) };
  const follow = '按你推荐的方案实现并交付收尾';
  const f = await classifier(
    '',
    actionsBlock([{ tool: 'dispatch_task', goal_id: 'footer', project_path: null, after_delivery: 'closeout', context_message_ids: ['plan'] }], '我按推荐方案继续处理并收尾。'),
  );
  await routeAgentBotInput(f.options('receipt', proposal.text, { ...options,
    receipt: { rootId: 'footer', messageId: 'plan', ownerInputId: 'request', depth: 1 } }));
  const input = f.options('follow', follow, options);
  const decision = await routeAgentBotInput(input);
  expect(f.calls).toHaveLength(2);
  expect(JSON.parse(f.calls[0]!).ineligibleActivityIds).toEqual(['footer']);
  expect(JSON.parse(f.calls[1]!)).toMatchObject({
    continuableActivities: [{ activityId: 'footer', latestReplyId: 'plan' }], updated: [], messageUpdates: [],
  });
  expect(f.calls[1]).not.toContain(proposal.text);
  expect(decision).toMatchObject({ targets: [{ activityId: 'footer', afterDelivery: 'closeout' }] });
  expect(await routeAgentBotInput(input)).toEqual(decision);
  expect(f.calls).toHaveLength(2);

  const g = await classifier(
    actionsBlock([{ tool: 'dispatch_task', new_goal: { kind: 'question', title: '独立比较' }, project_path: null }], '我另开目标比较这个方案。'),
  );
  const independent = await routeAgentBotInput(g.options('other', '另开一个活动独立比较这个方案。', options));
  expect(independent).toMatchObject({ targets: [{ new: { goal: '独立比较' } }] });
  expect(g.calls).toHaveLength(1);
});

it('caps quoted text while keeping full long originals and deltas that share the same first 720 characters', async () => {
  const f = await classifier();
  const long = '甲'.repeat(60_001);
  const first = { id: 'first', text: long + 'A', position: 1, role: 'user' as const, rootIds: [] };
  await routeAgentBotInput(f.options('first', first.text, { quotedMessage: { id: 'quote', text: long + 'B' } }));
  await routeAgentBotInput(f.options('second', '继续', { messages: [{ ...first, text: long + 'C' }] }));
  expect(JSON.parse(f.calls[0]!).ownerMessage.text).toBe(first.text);
  expect(JSON.parse(f.calls[0]!).ownerMessage.quotedReference.text).toBe(long.slice(0, 1600));
  expect(JSON.parse(f.calls[1]!).messageUpdates[0].text).toBe(long + 'C');
});

it('rebuilds without the previous owner message when it was withdrawn before the next turn', async () => {
  const f = await classifier();
  const first = { id: 'first', text: '保留', position: 1, role: 'assistant' as const, rootIds: [] };
  const removed = { id: 'removed', text: '待撤回', position: 2, role: 'user' as const, rootIds: [] };
  await routeAgentBotInput(f.options(removed.id, removed.text, { messages: [first, removed] }));
  await routeAgentBotInput(f.options('next', '继续', { messages: [first] }));
  expect(f.samples[1]).toMatchObject({ resumed: false });
  expect(JSON.parse(f.calls[1]!).messageUpdates).toEqual([first]);
  expect(f.calls[1]).not.toContain(removed.text);
});

it('passes explicit quoted reference and valid message context on dispatch_task', async () => {
  const messages = [
    { id: 'input', text: '采购和运输', position: 1, role: 'user' as const, rootIds: ['buy', 'ship'] },
    { id: 'activity', text: '活动方案', position: 2, role: 'assistant' as const, rootIds: ['buy'] },
    { id: 'main', text: '主聊答复', position: 3, role: 'assistant' as const, rootIds: [] },
  ];
  const f = await classifier(
    actionsBlock([{
      tool: 'dispatch_task',
      new_goal: { kind: 'question', title: '复核运输' },
      project_path: null,
      use_quote: true,
      context_message_ids: ['main'],
    }], '我基于主聊答复和引用另开复核目标。'),
  );
  const result = await routeAgentBotInput(f.options('discuss', '请复核能否五天送达', { messages, quotedMessage: messages[1]! }));
  expect(result).toMatchObject({ targets: [{ useQuote: true, context: { messages: ['main'] } }] });
  expect(f.calls).toHaveLength(1);
});

it('blocks privilege escalation on a malformed evidence repair', async () => {
  const f = await classifier({ targets: [{ activityId: '采购', context: { messages: [{ id: 'missing', intent: 'cancel' }] } }] },
    { targets: [{ activityId: '采购', intent: 'closeout' }] });
  await expect(routeAgentBotInput(f.options('current', '继续检查'))).rejects.toThrow();
});

function queue(ownerBurstMs = 0) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const duplex = createAgentBotDuplex(ownerBurstMs);
  const trace: string[] = [];
  const batches: string[][] = [];
  const ports: AgentBotDuplexPorts = {
    sessionId: 'batch', receive: async input => { trace.push('receive ' + input.clientId); return 'accepted'; },
    restoreActivities: async () => activities,
    waitUntilReady: async () => {},
    decide: async input => {
      trace.push('single ' + input.clientId);
      if (input.clientId === 'busy') {
        entered.resolve();
        await release.promise;
      }
      return empty;
    },
    decideBatch: async requests => {
      batches.push(requests.map(([input]) => input.clientId));
      return requests.map(() => empty);
    },
    notice: async (input, notice) => { trace.push('reply ' + input.clientId + ' ' + notice.reply); },
    skip: async input => { trace.push('skip ' + input.clientId); },
    bind: async (input, _id, targets) => {
      for (const item of targets ?? []) trace.push('bind ' + input.clientId + ' ' + item.rootId);
      return targets;
    },
    run: async batch => { trace.push('run ' + batch.rootId); return 'ok'; },
    publish: async () => ({ published: true, delivered: true, delegated: false }),
    settle: async input => { trace.push('settle ' + input.clientId); },
    warn: vi.fn(),
  };
  const submit = (clientId: string, extra: Partial<AgentBotRoutingInput> = {}) =>
    duplex.submit({ clientId, text: clientId, ...extra }, ports);
  const start = async () => {
    await submit('busy');
    await entered.promise;
  };
  const receipt = (id: string) => submit(id, { receipt: { rootId: '采购', messageId: 'pub-' + id, depth: 1 } });
  return { start, release, submit, receipt, trace, batches, ports, duplex };
}

it('admits close user messages immediately and makes one decision without discarding a draft', async () => {
  vi.useFakeTimers();
  try {
    const h = queue(60);
    await h.submit('question');
    await vi.advanceTimersByTimeAsync(29);
    await h.submit('correction');
    expect(h.trace).toEqual(['receive question', 'receive correction']);
    await vi.advanceTimersByTimeAsync(31);
    expect(h.batches).toEqual([['question', 'correction']]);
    expect(h.trace.filter(x => x.startsWith('skip '))).toEqual(['skip question', 'skip correction']);
    await h.submit('solo');
    await vi.advanceTimersByTimeAsync(60);
    expect(h.trace).toContain('single solo');
    await h.submit('quoted', { replyToClientId: 'question' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.trace).toContain('single quoted');
    await h.submit('cancelled');
    h.duplex.abortAll();
    await vi.advanceTimersByTimeAsync(60);
    expect(h.trace).not.toContain('single cancelled');
  } finally {
    vi.useRealTimers();
  }
});

it('admits during a blocked turn then jointly classifies four receipts and two corrections before delivering either goal', async () => {
  const h = queue();
  const f = await classifier(batchBlock([
    ...['r1', 'r2', 'r3', 'r4'].map(event_id => ({ event_id, actions: [] })),
    {
      event_id: 'u1',
      reply: '先跟进采购。',
      actions: [
        { tool: 'dispatch_task', goal_id: '采购', project_path: null, part: '采购和运输都周五交' },
        { tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '采购和运输都周五交', superseded_by: 'u2' },
      ],
    },
    {
      event_id: 'u2',
      reply: '运输按周四安排',
      actions: [{ tool: 'dispatch_task', goal_id: '运输', project_path: null }],
    },
  ]));
  h.ports.decideBatch = async requests => routeAgentBotBatch(requests.map(([input, , , , context]) =>
    f.options(input.clientId, input.text, { receipt: input.receipt, appendableActivityIds: context?.appendableActivityIds })));
  await h.start();
  for (const id of ['r1', 'r2', 'r3', 'r4']) await h.receipt(id);
  await h.submit('u1', { text: '采购和运输都周五交' });
  await h.submit('u2', { text: '运输改成周四' });
  expect(h.trace.at(-1)).toBe('receive u2');
  expect(f.calls).toHaveLength(0);
  h.release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('settle u2'));
  expect(h.trace.filter(item => item.startsWith('bind'))).toEqual(['bind u1 采购', 'bind u2 运输']);
  expect(h.trace.indexOf('reply u2 运输按周四安排')).toBeGreaterThan(h.trace.indexOf('bind u2 运输'));
  expect(h.trace.filter(item => item.startsWith('skip r'))).toHaveLength(4);
  expect(f.calls).toHaveLength(1);
  expect(f.samples).toMatchObject([{ batchSize: 6, generation: 0, attempt: 1 }]);
  expect(JSON.parse(f.calls[0]!).events.map((event: { source: string }) => event.source))
    .toEqual([...Array(4).fill('activity_receipt'), 'user', 'user']);
  const replay = await routeAgentBotInput(f.options('u1', '采购和运输都周五交'));
  expect(replay).toMatchObject({ targets: [{ activityId: '采购' }] });
  expect(f.calls).toHaveLength(1);
});

it('prioritizes user work across excess receipts and eventually accounts for every receipt once', async () => {
  const h = queue();
  await h.start();
  for (let n = 0; n < 12; n++) await h.receipt('r' + n);
  await h.submit('u1');
  await h.submit('u2');
  h.release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('skip r11'));
  expect(h.batches[0]).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'u1', 'u2']);
  expect(h.batches.flat()).toHaveLength(14);
  expect(new Set(h.batches.flat()).size).toBe(14);
});

it('isolates a failed batch and preserves processing for each user and system event', async () => {
  const h = queue();
  h.ports.decideBatch = async () => { throw new Error('invalid model output'); };
  await h.start();
  await h.submit('u');
  await h.submit('s', { systemEvent: { action: 'restore', activityId: '运输' } });
  h.release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('skip s'));
  expect(h.trace.filter(x => x.startsWith('single'))).toEqual(['single busy', 'single u', 'single s']);
  expect(h.ports.warn).toHaveBeenCalledTimes(1);
});

it('keeps a local reply out of execution and rejects receipt and system attempts to speak or acquire user authority', async () => {
  const f = await classifier(batchBlock([
    { event_id: 'u', reply: '四', actions: [] },
    { event_id: 'r', reply: '停止', actions: [{ tool: 'control_goal', goal_id: '运输', action: 'cancel', mode: 'now' }] },
    { event_id: 's', actions: [{ tool: 'dispatch_task', new_goal: { kind: 'project', title: 'unauthorized' }, project_path: null }] },
  ]));
  const requests = [
    f.options('u', '二加二等于几？'),
    f.options('r', '撤销运输', { receipt: { rootId: '采购', depth: 1, messageId: 'pub' } }),
    f.options('s', '', { input: { clientId: 's', text: '', systemEvent: { activityId: '运输', action: 'restore' } } }),
  ];
  await expect(routeAgentBotBatch(requests)).rejects.toThrow(/receipt|reply|system/i);

  const g = await classifier(batchBlock([
    { event_id: 'u', reply: '四', actions: [] },
    { event_id: 'r', actions: [] },
    { event_id: 's', actions: [] },
  ]));
  const cleanRequests = [
    g.options('u', '二加二等于几？'),
    g.options('r', '撤销运输', { receipt: { rootId: '采购', depth: 1, messageId: 'pub' } }),
    g.options('s', '', { input: { clientId: 's', text: '', systemEvent: { activityId: '运输', action: 'restore' } } }),
  ];
  expect(await routeAgentBotBatch(cleanRequests)).toEqual([{ ...empty, reply: '四' }, empty, empty]);
  expect(await routeAgentBotBatch(cleanRequests)).toEqual([{ ...empty, reply: '四' }, empty, empty]);
  expect(g.calls).toHaveLength(1);
});

it('keeps a new goal addressable by a later batch event via @1.1 alias without leaking earlier input text', async () => {
  const f = await classifier(batchBlock([
    { event_id: 'new1', reply: '我来写标语。', actions: [{ tool: 'dispatch_task', new_goal: { kind: 'question', title: '标语' }, project_path: null }] },
    { event_id: 'u2', reply: '我补充到标语目标。', actions: [{ tool: 'dispatch_task', goal_id: '@1.1', context_message_ids: ['later'] }] },
  ]));
  const requests = [
    f.options('new1', '写标语'),
    f.options('u2', '不要提日期', { messages: [
      { id: 'later', rootIds: [], text: '新增资料', role: 'assistant', position: 2 },
    ] }),
  ];
  const decisions = await routeAgentBotBatch(requests);
  expect(decisions).toMatchObject([
    { targets: [{ new: { goal: '标语' } }] },
    { targets: [{ activityId: 'new1', context: { messages: ['later'] } }] },
  ]);
  expect(f.calls[0]!.split('写标语')).toHaveLength(2);
});

it.each([
  batchBlock([{ event_id: 'u1', reply: '好的', actions: [] }]),
  batchBlock([{ event_id: 'u1', reply: '好的', actions: [] }, { event_id: 'u1', reply: '好的', actions: [] }]),
  batchBlock([{ event_id: 'u2', reply: '好的', actions: [] }, { event_id: 'u1', reply: '好的', actions: [] }]),
  batchBlock([{ event_id: 'u1', reply: '好', actions: [{ tool: 'dispatch_task', goal_id: '采购', project_path: null, superseded_by: 'u2' }] }, { event_id: 'u2', reply: '好', actions: [{ tool: 'dispatch_task', goal_id: '运输', project_path: null }] }]),
])('repairs malformed batch output in place without replacing a named activity %#', async bad => {
  const good = batchBlock([{ event_id: 'u1', reply: '好的', actions: [] }, { event_id: 'u2', reply: '你好', actions: [] }]);
  const f = await classifier(bad, good);
  const result = routeAgentBotBatch([f.options('u1', '收到', {
    attachments: [{ id: 'input:1', name: 'one', available: true, type: 'image' }],
  }), f.options('u2', '你好')]);
  if (bad.includes('"goal_id":"采购"')) {
    await expect(result).rejects.toThrow(/supersession|repair/i);
    expect(f.samples).toMatchObject([{ generation: 0, resumed: false }]);
  } else {
    await expect(result).resolves.toEqual([{ ...empty, reply: '好的' }, { ...empty, reply: '你好' }]);
    expect(f.samples).toMatchObject([{ generation: 0, resumed: false }, { generation: 0, resumed: true }]);
    expect(Object.keys(JSON.parse(f.calls[1]!))).toEqual(['repair']);
  }
});

it('resets evidence indexes after compaction, patches only changed fields and avoids immediate rotation after a large anchor', async () => {
  const f = await classifier();
  const messages = Array.from({ length: 40 }, (_, i) => ({
    id: 'm' + i, text: '甲'.repeat(720), position: i + 1, role: 'assistant' as const, rootIds: ['采购'],
  }));
  const turns = [{ rootId: '采购', inputId: 'm35', ownerText: '旧任务' }];
  const previous = { ...activities[0]!, updatedAt: 1, conclusion: '旧结论' };
  const watermarks = new Map([['采购', 1], ['运输', 6]]);
  const base = { messages, turns, watermarks, activities: [previous, activities[1]!] };
  await routeAgentBotInput(f.options('first', '旧任务', base));
  await routeAgentBotInput(f.options('second', '新任务', { ...base, watermarks: new Map([['采购', 2]]),
    activities: [{ ...previous, updatedAt: 2 }, activities[1]!] }));
  await routeAgentBotInput(f.options('third', '更正', { ...base, activities }));
  await routeAgentBotInput(f.options('fourth', '复核', { ...base, takeCompaction: () => true }));
  await routeAgentBotInput(f.options('fifth', '继续', base));
  const payloads = f.calls.map(item => JSON.parse(item));
  expect(f.samples.slice(0, 3)).toMatchObject([{ resumed: false }, { resumed: true }, { resumed: true }]);
  expect(payloads[1]).not.toHaveProperty('activityEvents');
  expect(payloads[1].watermarkChanges).toEqual({ 采购: 2, 运输: null });
  expect(payloads[2].activityEvents).toMatchObject([{ id: '采购', note: null }]);
  expect(payloads[3]).toMatchObject({ reanchoredAfterCompaction: true, watermarks: { 采购: 1, 运输: 6 } });
  expect(payloads[3].messageUpdates).toEqual(messages.slice(-30));
  expect(payloads[3].turnUpdates).toHaveLength(1);
  expect(payloads[4].messageUpdates).toEqual([]);
});

it('sends repeated receipt text only once while keeping the evidence ID', async () => {
  const f = await classifier('');
  await routeAgentBotInput(f.options('r', '来自采购的一份完整结论', {
    receipt: { messageId: 'm', rootId: '采购', depth: 1 },
    messages: [{ id: 'm', text: '来自采购的一份完整结论', role: 'assistant', rootIds: ['采购'], position: 1 }],
  }));
  expect(f.calls[0]!.split('来自采购')).toHaveLength(2);
  expect(JSON.parse(f.calls[0]!).messageUpdates).toEqual([{ id: 'm', rootIds: ['采购'], role: 'assistant', position: 1, textFrom: 'm' }]);
});

it('distinguishes a broken continuation chain from a provider miss and retains the prior usage without logging content', () => {
  const measure = (id: string, previous: string | undefined, cached: number) => {
    const trace = beginAgentBotCacheDiagnostic('t');
    const attempt = observeAgentBotCacheRequest('t', 'websocket', 'private-upstream',
      Buffer.from(JSON.stringify({ input: ['private-message'], previous_response_id: previous })));
    attempt?.receive({ type: 'response.completed', response: { id, output: [], usage: {
      input_tokens: 10_000, input_tokens_details: { cached_tokens: cached },
    } } });
    trace.close();
    return trace.sample();
  };
  measure('a', undefined, 8192);
  expect(measure('b', 'unobserved-id', 0)).toMatchObject({ prefix: 'unavailable', unavailableReason: 'previous-response-mismatch',
    cachedTokens: 0, priorCachedTokens: 8192 });
  const next = measure('c', 'b', 9000);
  expect(next).toMatchObject({ unavailableReason: 'missing-prior-input', cachedTokens: 9000, priorCachedTokens: 0 });
  expect(JSON.stringify(next)).not.toContain('private-');
  expect(measure('d', undefined, 9700)).toMatchObject({ prefix: 'no-baseline', priorCachedTokens: 9000 });
});

it('binds both parts before the new activity publishes one response to its two inputs', async () => {
  const h = queue();
  const published: string[][] = [];
  h.ports.decideBatch = async () => [
    { ...empty, targets: [{ new: { kind: 'question', goal: '标语' }, part: '写标语' }] },
    { ...empty, targets: [{ activityId: 'draft', part: '不要日期' }] },
  ];
  const delivered: string[][] = [];
  h.ports.run = async batch => {
    h.trace.push('run ' + batch.rootId);
    delivered.push(batch.inputs.map(item => item.part ?? item.text));
    return 'ok';
  };
  h.ports.publish = async (_root, inputs) => {
    published.push(inputs.map(item => item.clientId));
    return { published: true, delivered: true, delegated: false };
  };
  await h.start();
  await h.submit('draft', { text: '写标语' });
  await h.submit('amend', { text: '不要日期' });
  h.release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('settle amend'));
  expect(delivered).toEqual([['写标语', '不要日期']]);
  expect(published).toEqual([['draft', 'amend']]);
  expect(h.trace.indexOf('bind amend draft')).toBeLessThan(h.trace.indexOf('run draft'));
});

it('treats short event numbers as batch-local and never as an activity ID', async () => {
  const f = await classifier(batchBlock([
    { event_id: 1, reply: '先跟进运输。', actions: [{ tool: 'dispatch_task', goal_id: '运输', project_path: null, superseded_by: 2 }] },
    { event_id: 2, reply: '已改为周四。', actions: [{ tool: 'dispatch_task', goal_id: '运输', project_path: null }] },
  ]));
  const requests = [f.options('first', '运输周五交'), f.options('second', '运输改成周四')];
  const [before, after] = await routeAgentBotBatch(requests);
  expect(before).toEqual(empty);
  expect(after).toMatchObject({ targets: [{ activityId: '运输' }] });
  expect(JSON.parse(f.calls[0]!).events).toMatchObject([{ eventId: 1 }, { eventId: 2 }]);
  expect(await routeAgentBotBatch(requests)).toEqual([before, after]);
  expect(f.calls).toHaveLength(1);
});

it.each(['independent', 'compete_and_review'])('preserves the explicit mode %s regardless of wording', async collaborationMode => {
  const text = '用两个独立会话分别判断并汇总';
  const f = await classifier(actionsBlock(
    ['成本', '时效'].map(title => ({
      tool: 'dispatch_task',
      new_goal: { kind: 'question', title },
      project_path: null,
      shared_request: true,
      collaboration_mode: collaborationMode,
      speaker_label: title,
      collaboration_role: title === '成本' && collaborationMode === 'compete_and_review' ? 'reviewer' : 'participant',
    })),
    '已按指定模式发起讨论。',
  ));
  const result = await routeAgentBotInput(f.options('u', text));
  expect(result).toMatchObject({ targets: [
    { collaborationMode, speakerLabel: '成本', sharedRequest: true },
    { collaborationMode, speakerLabel: '时效', sharedRequest: true },
  ] });
});

it('addresses the second newly split result and replays its durable ID after a restart', async () => {
  const h = queue();
  const f = await classifier(batchBlock([
    {
      event_id: 1,
      reply: '已拆分成货物和快递两个目标。',
      actions: [
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '货物' }, project_path: null, part: '货物报价' },
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '快递' }, project_path: null, part: '快递报价' },
      ],
    },
    {
      event_id: 2,
      reply: '已补充到快递目标。',
      actions: [{ tool: 'dispatch_task', goal_id: '@1.2' }],
    },
  ]));
  h.ports.decideBatch = async requests => routeAgentBotBatch(requests.map(([input]) =>
    f.options(input.clientId, input.text)));
  await h.start();
  await h.submit('first', { text: '货物报价，快递报价' });
  await h.submit('revision', { text: '快递优先时效' });
  h.release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('settle revision'));
  const second = h.trace.find(item => item.startsWith('bind first activity-'))!.split(' ')[2]!;
  expect(h.trace).toContain('bind revision ' + second);
  expect(h.trace.filter(item => item.startsWith('run '))).toEqual(['run first', 'run ' + second, 'run ' + second]);
  expect(await routeAgentBotInput(f.options('revision', '快递优先时效', {
    activities: [{ id: second, kind: 'question', goal: '快递', pendingInputs: [] }],
  }))).toMatchObject({ targets: [{ activityId: second }] });
  expect(f.calls).toHaveLength(1);
});

it('rejects a forward reference before the first binding even alongside a valid existing goal', async () => {
  const bad = batchBlock([
    {
      event_id: 1,
      reply: '试图引用后续目标。',
      actions: [
        { tool: 'dispatch_task', goal_id: '采购', project_path: null },
        { tool: 'dispatch_task', goal_id: '@2.1', project_path: null },
      ],
    },
    {
      event_id: 2,
      reply: '新开快递。',
      actions: [{ tool: 'dispatch_task', new_goal: { kind: 'question', title: '快递' }, project_path: null }],
    },
  ]);
  const f = await classifier(bad, bad);
  await expect(routeAgentBotBatch([f.options('one', '都改成周五'), f.options('two', '快递报价')])).rejects.toThrow(/batch activity/);
  expect(f.calls).toHaveLength(2);
});

it('checks for new user work between individual fallback turns when a background batch fails', async () => {
  const h = queue();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  h.ports.decideBatch = async () => { throw new Error('failed background batch'); };
  const single = h.ports.decide;
  h.ports.decide = async (...request) => {
    const route = await single(...request);
    if (request[0].clientId === 'r1') {
      entered.resolve();
      await release.promise;
    }
    return route;
  };
  await h.start();
  await h.receipt('r1');
  await h.receipt('r2');
  await h.receipt('r3');
  h.release.resolve();
  await entered.promise;
  await h.submit('new');
  release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('skip r3'));
  expect(h.trace.filter(item => item.startsWith('single'))).toEqual([
    'single busy', 'single r1', 'single new', 'single r2', 'single r3',
  ]);
  expect(h.ports.warn).toHaveBeenCalledTimes(1);
});

it('resolves an absolute target position before excluding the superseded part of a mixed fan-out', async () => {
  const f = await classifier(batchBlock([
    {
      event_id: 1,
      reply: '已安排采购与标语。',
      actions: [
        { tool: 'dispatch_task', goal_id: '采购', project_path: null, part: '采购和运输周五交' },
        { tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '采购和运输周五交', superseded_by: 2 },
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '标语' }, project_path: null, part: '写一句标语' },
      ],
    },
    {
      event_id: 2,
      reply: '已更新运输和标语。',
      actions: [
        { tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '运输周四' },
        { tool: 'dispatch_task', goal_id: '@1.3', part: '标语不提日期' },
      ],
    },
  ]));
  const requests = [f.options('mixed', '采购和运输周五交，写一句标语'), f.options('change', '运输周四，标语不提日期')];
  const decisions = await routeAgentBotBatch(requests);
  expect(decisions).toMatchObject([
    { targets: [{ activityId: '采购' }, { new: { goal: '标语' } }] },
    { targets: [{ activityId: '运输' }, { activityId: 'mixed' }] },
  ]);
  expect(await routeAgentBotBatch(requests)).toEqual(decisions);
  expect(f.calls).toHaveLength(1);
});

it('shares the original discussion question when all independent new_goal perspectives set shared_request', async () => {
  const text = '两个独立会话分别评估这笔差额，最后汇总。';
  const f = await classifier(actionsBlock(
    ['成本', '时效'].map(title => ({
      tool: 'dispatch_task',
      new_goal: { kind: 'question', title },
      project_path: null,
      shared_request: true,
      collaboration_mode: 'round_robin',
      speaker_label: title,
      collaboration_role: title === '时效' ? 'moderator' : 'participant',
    })),
    '已发起两方讨论。',
  ));
  const result = await routeAgentBotInput(f.options('u', text));
  expect(result).toMatchObject({ targets: [
    { sharedRequest: true, speakerLabel: '成本', collaborationMode: 'round_robin' },
    { sharedRequest: true, speakerLabel: '时效', collaborationMode: 'round_robin' },
  ] });
  expect(f.calls).toHaveLength(1);
});

it('counts fallback and failed routing separately from successful receipt observations', async () => {
  const h = queue();
  const timing = vi.fn();
  h.ports.observeRouting = timing;
  h.ports.decideBatch = async () => { throw new Error('batch failed'); };
  await h.start();
  h.ports.decide = async input => {
    if (!input.receipt) throw new Error('single failed');
    return empty;
  };
  await h.receipt('evidence');
  await h.submit('u');
  h.release.resolve();
  await vi.waitFor(() => expect(timing).toHaveBeenCalledTimes(3));
  expect(timing.mock.calls.map(row => row[0])).toMatchObject([
    { source: 'user', failed: false, fallback: false },
    { source: 'user', failed: true, fallback: true },
    { source: 'activity_receipt', failed: false, fallback: true },
  ]);
});

it('keeps the meaning of a replaced clause without sharing unrelated text on replay', async () => {
  const text = '标语用中文，采购和运输周五交，再单独报价';
  const f = await classifier(batchBlock([
    {
      event_id: 1,
      reply: '先记录运输。',
      actions: [{ tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '采购和运输周五交', superseded_by: 2 }],
    },
    {
      event_id: 2,
      reply: '已更新运输和采购。',
      actions: [
        { tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '运输改到周四' },
        { tool: 'dispatch_task', goal_id: '采购', project_path: null, part: '采购仍然周五' },
      ],
    },
  ]));
  const requests = [f.options('one', text), f.options('two', '运输改到周四，采购仍然周五')];
  const decisions = await routeAgentBotBatch(requests);
  const start = text.indexOf('采购');
  expect(decisions[1]).toMatchObject({ targets: [
    { activityId: '运输', context: { replaces: [{ inputId: 'one', start, end: start + '采购和运输周五交'.length }] } },
    { activityId: '采购' },
  ] });
  const after = decisions[1]!;
  if (!('targets' in after)) throw new Error('Expected target list.');
  expect(after.targets[1]?.context?.replaces).toBeUndefined();
  expect(await routeAgentBotInput(requests[1]!)).toEqual(after);
  expect(f.calls).toHaveLength(1);
});

it('uses only quoted constraints from the current instruction for a dependent part', async () => {
  const text = '核对串行工期最多五天，若超期让运输复核';
  const f = await classifier(actionsBlock([
    { tool: 'dispatch_task', new_goal: { kind: 'question', title: '工期核对' }, project_path: null, part: '核对串行工期最多五天' },
    { tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '若超期让运输复核', constraints: ['串行工期最多五天'] },
  ], '已分别派发。'));
  const route = await routeAgentBotInput(f.options('u', text));
  expect(route).toMatchObject({ targets: [
    { new: { goal: '工期核对' } },
    { activityId: '运输', context: { constraints: [{ inputId: 'u', start: 2, end: text.indexOf('，') }] } },
  ] });
  expect(f.calls).toHaveLength(1);
});

it('rotates a stalled runtime before sending and closes its late opening without a second model call', async () => {
  const f = await classifier('收到');
  const request = f.options('one', '你好', { openTimeoutMs: 30 });
  const previous = request.open;
  const late = Promise.withResolvers<Awaited<ReturnType<typeof previous>>>();
  const keys: string[] = [];
  let firstSignal: AbortSignal | undefined;
  request.open = async (durable, host) => {
    keys.push(durable.key);
    if (keys.length > 1) return previous(durable, host);
    firstSignal = host.signal;
    return late.promise;
  };
  expect(await routeAgentBotInput(request)).toMatchObject({ reply: '收到' });
  expect(f.samples).toMatchObject([{ failure: 'open-timeout', attempt: 1 }, { attempt: 2, generation: 1 }]);
  expect(new Set(keys).size).toBe(2);
  expect(firstSignal?.aborted).toBe(true);
  const call = vi.fn();
  const close = vi.fn(async () => {});
  late.resolve({ id: 'late', resumed: false, call, close });
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(call).not.toHaveBeenCalled();
  expect(f.calls).toHaveLength(1);
});

it('never retries an open after owner cancellation or an already sent model request', async () => {
  const f = await classifier();
  const controller = new AbortController();
  const cancelled = vi.fn(async () => {
    controller.abort(new Error('cancelled'));
    return new Promise<never>(() => {});
  });
  await expect(routeAgentBotInput(f.options('a', '你好', {
    open: cancelled, openTimeoutMs: 25, signal: controller.signal,
  }))).rejects.toThrow('cancelled');
  expect(cancelled).toHaveBeenCalledOnce();
  const fail = vi.fn(async () => { throw new Error('delivery unconfirmed'); });
  await expect(routeAgentBotInput(f.options('b', '再次问好', {
    openTimeoutMs: 25,
    open: async () => ({ id: 'new', resumed: false, close: async () => {}, call: fail }),
  }))).rejects.toThrow('did not finish');
  expect(fail).toHaveBeenCalledOnce();
  expect(f.samples).toMatchObject([{ failure: 'aborted' }, { failure: 'turn' }]);
});

it('keeps a slot for old evidence during a sustained burst without delaying the first waiting user', async () => {
  const h = queue();
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    await h.start();
    await h.receipt('old');
    now.mockReturnValue(12_000);
    for (let i = 0; i < 9; i++) await h.submit('u' + i);
    h.release.resolve();
    await vi.waitFor(() => expect(h.trace).toContain('skip u8'));
    expect(h.batches[0]).toEqual(['old', 'u0', 'u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    expect(h.batches.flat().filter(id => id === 'old')).toHaveLength(1);
  } finally {
    now.mockRestore();
  }
});

it('answers from the main chat and gives status requests to the host without a second semantic decision', async () => {
  const f = await classifier(
    '你好，有什么需要处理的？',
    actionsBlock([{ tool: 'control_goal', action: 'status', goal_id: '采购' }], '我帮你查一下采购进展。'),
  );
  expect(await routeAgentBotInput(f.options('u', '你好'))).toMatchObject({ reply: '你好，有什么需要处理的？' });
  expect(await routeAgentBotInput(f.options('v', '采购进展如何'))).toMatchObject({ statusActivityIds: ['采购'] });
  expect(f.calls).toHaveLength(2);
});

it('accepts separate assignments with all selected restrictions when the title belongs to neither activity', async () => {
  const input = '【青梨对照试验】不联网。分别跟进两件事。采购核价。运输排期。';
  const f = await classifier(actionsBlock([
    { tool: 'dispatch_task', new_goal: { kind: 'question', title: '采购核价。' }, project_path: null, part: '采购核价。', constraints: ['不联网。'] },
    { tool: 'dispatch_task', new_goal: { kind: 'question', title: '运输排期。' }, project_path: null, part: '运输排期。', constraints: ['不联网。'] },
  ], '已分别派发并保留约束。'));
  const decision = await routeAgentBotInput(f.options('paired', input));
  expect(decision).toMatchObject({ targets: ['采购核价。', '运输排期。'].map(part => ({
    part, context: { constraints: [{ inputId: 'paired', start: input.indexOf('不'), end: input.indexOf('分') }] },
  })) });
  expect(f.calls).toHaveLength(1);
});

it('lets a conditional control_goal proceed to host checks', async () => {
  const f = await classifier(actionsBlock([
    { tool: 'control_goal', goal_id: '采购', action: 'closeout', mode: 'now' },
    { tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '检查运输' },
  ], '按你的条件发起收尾前检查。'));
  const result = await routeAgentBotInput(f.options('combined', '如果确认后再让采购收尾，检查运输'));
  expect(result).toMatchObject({
    targets: [
      { activityId: '采购', intent: 'closeout', mode: 'now' },
      { activityId: '运输', part: '检查运输' },
    ],
  });
  expect('actionFailures' in result && result.actionFailures).toBeFalsy();
  expect(f.calls).toHaveLength(1);
});

it('resolves batch references with the real goal and correction when checking an assignment', async () => {
  const f = await classifier(batchBlock([
    {
      event_id: 1,
      reply: '已安排标语。',
      actions: [
        { tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '运输周五交', superseded_by: 2 },
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '写标语' }, project_path: null, part: '写标语', constraints: ['不要日期'] },
      ],
    },
    {
      event_id: 2,
      reply: '已更新运输和标语。',
      actions: [
        { tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '运输改周四' },
        { tool: 'dispatch_task', goal_id: '@1.2', part: '标语保留' },
      ],
    },
  ]));
  const [first, second] = await routeAgentBotBatch([
    f.options('one', '运输周五交，写标语，不要日期'), f.options('two', '运输改周四，标语保留'),
  ]);
  expect(first).toMatchObject({ targets: [{ new: { goal: '写标语' } }] });
  expect(second).toMatchObject({ targets: [{ activityId: '运输' }, { activityId: 'one' }] });
  expect(f.calls).toHaveLength(1);
});

it('keeps shared restrictions with a same-batch correction', async () => {
  const text = '采购和运输周五交。另写标语。不设提醒。';
  const f = await classifier(batchBlock([
    {
      event_id: 1,
      reply: '已安排采购和标语。',
      actions: [
        { tool: 'dispatch_task', goal_id: '采购', project_path: null, part: '采购和运输周五交。', constraints: ['不设提醒。'] },
        { tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '采购和运输周五交。', constraints: ['不设提醒。'], superseded_by: 2 },
        { tool: 'dispatch_task', new_goal: { kind: 'question', title: '写标语' }, project_path: null, part: '另写标语。' },
      ],
    },
    {
      event_id: 2,
      reply: '已更新运输和标语。',
      actions: [
        { tool: 'dispatch_task', goal_id: '运输', project_path: null, part: '运输改周四' },
        { tool: 'dispatch_task', goal_id: '@1.3', part: '标语不写日期' },
      ],
    },
  ]));
  const requests = [f.options('first', text), f.options('follow', '运输改周四，标语不写日期')];
  const [first, second] = await routeAgentBotBatch(requests);
  expect(first).toMatchObject({ targets: [{ activityId: '采购' }, { new: { goal: '写标语' } }] });
  expect(second).toMatchObject({ targets: [{ activityId: '运输', context: {
    replaces: [{ inputId: 'first', start: 0, end: '采购和运输周五交。'.length }] } }, { activityId: 'first' }] });
  expect(await routeAgentBotBatch(requests)).toEqual([first, second]);
  expect(f.calls).toHaveLength(1);
});

it('holds concurrent owner corrections together even when an invalid batch needs independent decisions', async () => {
  const h = queue();
  const runs: string[][] = [];
  h.ports.decideBatch = async () => { throw new Error('Malformed result'); };
  await h.start();
  h.ports.decide = async input => input.clientId === 'first'
    ? { targets: [{ new: { kind: 'question', goal: '标语' } }], moveInputIds: [] }
    : { targets: [{ activityId: 'first' }], moveInputIds: [] };
  h.ports.run = async batch => {
    runs.push(batch.inputs.map(item => item.clientId));
    return 'one result';
  };
  await h.submit('first');
  await h.submit('correction');
  h.release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('settle correction'));
  expect(runs).toEqual([['first', 'correction']]);
});

it('never changes a control boundary during a format repair', async () => {
  const f = await classifier(
    actionsBlock([{ tool: 'dispatch_task', goal_id: '采购', project_path: null }], ''),
    actionsBlock([{ tool: 'control_goal', goal_id: '采购', action: 'closeout', mode: 'now' }], '已收尾。'),
  );
  const res = await routeAgentBotInput(f.options('u', '继续实现'));
  expect(res).toMatchObject({ targets: [], actionFailures: [expect.anything()] });
});

it('lets a new owner message interrupt a slow read-only observation and includes the same evidence exactly once', async () => {
  vi.useFakeTimers();
  const h = queue();
  const entered = Promise.withResolvers<void>();
  try {
    h.ports.decide = async (_input, _activities, signal) => {
      entered.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    await h.receipt('slow');
    await entered.promise;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(h.trace).toEqual(['receive slow']);
    await h.submit('user');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.batches).toEqual([['slow', 'user']]);
    expect(h.trace.filter(item => item.startsWith('skip'))).toEqual(['skip slow', 'skip user']);
    expect(h.trace.some(item => item.startsWith('settle'))).toBe(false);
    expect(h.ports.warn).not.toHaveBeenCalled();
  } finally {
    h.duplex.abortAll();
    vi.useRealTimers();
  }
});

it('rejects constraints not present verbatim in the event instruction', async () => {
  const f = await classifier(batchBlock([
    { event_id: 1, reply: '好。', actions: [{ tool: 'dispatch_task', goal_id: '采购', project_path: null, constraints: ['不改价格'] }] },
    { event_id: 2, reply: '好。', actions: [{ tool: 'dispatch_task', goal_id: '运输', project_path: null, constraints: ['不改价格'] }] },
  ]));
  const [, second] = await routeAgentBotBatch([f.options('one', '采购不改价格'), f.options('two', '运输提前')]);
  expect(second).toMatchObject({ targets: [], actionFailures: [expect.objectContaining({ errorCode: 'INVALID_ARGS' })] });
});

it('normalizes the observed batch shorthand shapes and still enforces the batch schema', async () => {
  const shorthand = await classifier('```cindy-actions\n' + JSON.stringify({
    batch_decision: [
      { event_id: 1, reply: '采购好了。', actions: [] },
      { event_id: 2, reply: '运输好了。', actions: [] },
    ],
  }) + '\n```');
  expect(await routeAgentBotBatch([shorthand.options('one', '采购'), shorthand.options('two', '运输')]))
    .toMatchObject([{ reply: '采购好了。' }, { reply: '运输好了。' }]);
  expect(shorthand.calls).toHaveLength(1);

  const bareArray = await classifier('```cindy-actions\n' + JSON.stringify([
    { tool: 'batch_decision', event_id: 1, reply: '采购好了。', actions: [] },
    { tool: 'batch_decision', event_id: 2, reply: '运输好了。', actions: [] },
  ]) + '\n```');
  expect(await routeAgentBotBatch([bareArray.options('one', '采购'), bareArray.options('two', '运输')]))
    .toMatchObject([{ reply: '采购好了。' }, { reply: '运输好了。' }]);
  expect(bareArray.calls).toHaveLength(1);

  const bad = '```cindy-actions\n' + JSON.stringify({ batch_decision: [{ event_id: 1, reply: '好。' }, { reply: '缺 event_id' }] }) + '\n```';
  const invalid = await classifier(bad, bad);
  await expect(routeAgentBotBatch([invalid.options('one', '采购'), invalid.options('two', '运输')]))
    .rejects.toThrow(/event_id/i);
});

it('allows an owner split retry after a whole-batch failure to execute closeout and dispatch actions', async () => {
  const h = queue();
  h.ports.authorize = async (_input, actions) => actions.map(({ id, action }) => ({
    id, action, retain: false, scope: 'each' as const,
  }));
  h.ports.current = async () => true;
  h.ports.failRouting = vi.fn(async () => true);
  h.ports.decideBatch = async () => { throw new AgentBotDecisionProblem('format', 'Batch output failed'); };
  await h.start();
  h.ports.decide = async input => {
    if (input.clientId !== 'first') return { targets: [], moveInputIds: [], reply: '明白。' };
    return {
      targets: [
        { activityId: '采购', intent: 'closeout_only', mode: 'now' },
        { new: { kind: 'question', goal: '修复任务' }, directSession: { projectPath: null } },
      ],
      moveInputIds: [],
      reply: '已提交。',
    };
  };
  await h.submit('first');
  await h.submit('second');
  h.release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('run 采购'));
  expect(h.trace).toContain('bind first 采购');
  expect(h.trace).toContain('bind first first');
  expect(h.trace).toContain('reply second 明白。');
  expect(h.ports.failRouting).not.toHaveBeenCalled();
});

it('carries a failed unrouted owner input into the next owner message decision', async () => {
  const h = queue();
  const prior = { clientId: 'failed-instruction', text: '把三个目标先收尾再归档' };
  h.ports.carryoverInputs = async input => input.clientId === 'follow-up' ? [prior] : [];
  h.ports.authorize = async (_input, actions) => actions.map(({ id, action }) => ({
    id, action, retain: false, scope: 'each' as const,
  }));
  h.ports.current = async () => true;
  const decisions: [string, Route][] = [
    [prior.clientId, { targets: [{ activityId: '采购', intent: 'closeout_only', mode: 'now' }], moveInputIds: [] }],
    ['follow-up', { targets: [], moveInputIds: [], reply: '明白。' }],
  ];
  h.ports.decideBatch = async requests => {
    h.batches.push(requests.map(([input]) => input.clientId));
    return requests.map(([input]) => decisions.find(([id]) => id === input.clientId)![1]);
  };
  await h.start();
  await h.submit('follow-up');
  h.release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('run 采购'));
  expect(h.batches).toContainEqual([prior.clientId, 'follow-up']);
  expect(h.trace).toContain('bind failed-instruction 采购');
  expect(h.trace).toContain('reply follow-up 明白。');
  expect(h.trace).not.toContain('receive failed-instruction');
});

it('answers social messages and scalar questions without another decision', async () => {
  const f = await classifier('不客气', '9.25', '-2');
  expect(await routeAgentBotInput(f.options('a', '谢谢'))).toEqual({ ...empty, reply: '不客气' });
  expect(await routeAgentBotInput(f.options('b', '总值'))).toMatchObject({ reply: '9.25' });
  expect(await routeAgentBotInput(f.options('c', '结果呢'))).toMatchObject({ reply: '-2' });
  expect(f.calls).toHaveLength(3);
});

it('repairs an empty owner decision after a silent receipt and continues the waiting activity exactly once', async () => {
  const h = queue();
  const message = { id: 'plan', position: 1, role: 'assistant' as const, rootIds: ['运输'], text: '装车后告诉我，我再核对送达时间。' };
  const f = await classifier(
    '',
    '',
    actionsBlock([{ tool: 'dispatch_task', goal_id: '运输', project_path: null, context_message_ids: [message.id] }], '已通知运输核对送达时间。'),
  );
  const options = f.options('update', '装好了', { messages: [message] });
  await routeAgentBotInput(f.options('receipt', message.text, {
    messages: [message], receipt: { rootId: '运输', messageId: message.id, depth: 1 },
  }));
  h.ports.decide = () => routeAgentBotInput(options);
  await h.submit('update', { text: options.input.text });
  await vi.waitFor(() => expect(h.trace).toContain('settle update'));
  expect(h.trace).toEqual(['receive update', 'bind update 运输', 'reply update 已通知运输核对送达时间。', 'run 运输', 'settle update']);
  expect(f.calls).toHaveLength(3);
  expect(Object.keys(JSON.parse(f.calls[2]!))).toEqual(['repair']);
});

it('keeps an invalid decision retryable across restart and dispatches the original input once', async () => {
  const h = queue();
  const invalid = '{"targets":[{"activityId":"运输"}]}';
  const f = await classifier(invalid, invalid, actionsBlock([{ tool: 'dispatch_task', goal_id: '运输', project_path: null }], '继续跟进运输。'));
  const onDecisionFailure = vi.fn();
  const original = { clientId: 'update', text: '文件传好了', replyToClientId: 'quote', attachmentNames: ['report.pdf'] };
  let meta: ParallelBuddyMeta = { rootId: original.clientId, state: 'accepted', surface: 'agent-duplex' };
  h.ports.decide = input => routeAgentBotInput(f.options(input.clientId, input.text, { onDecisionFailure }));
  h.ports.failRouting = async (_input, issue) => {
    const failed = failAgentBotRouting(meta, { id: 'failure-1', issue });
    if (!failed) return false;
    meta = failed;
    return true;
  };
  await h.duplex.submit(original, h.ports);
  await vi.waitFor(() => expect(meta).toMatchObject({ state: 'failed', targets: [], routingFailure: { issue: 'format' } }));
  expect(onDecisionFailure.mock.calls).toEqual([[{
    reason: 'format', stage: 'repair', outputShape: 'object', outputChars: invalid.length, errorKind: 'json_syntax',
  }]]);
  expect(h.trace).toEqual(['receive update']);

  const restarted = createAgentBotDuplex();
  meta = readParallelBuddyMeta(JSON.stringify({ buddyParallel: meta }))!;
  const ports: AgentBotDuplexPorts = {
    ...h.ports,
    receive: async () => {
      const claimed = retryAgentBotRouting(meta, 'failure-1');
      if (!claimed) return 'duplicate';
      meta = claimed;
      return 'accepted';
    },
    decide: async (...args) => {
      expect(args[0]).toEqual(original);
      return h.ports.decide(...args);
    },
  };
  await Promise.all([restarted.submit(original, ports), restarted.submit(original, ports)]);
  await vi.waitFor(() => expect(h.trace).toContain('settle update'));
  expect(meta.routingFailure).toBeUndefined();
  expect(h.trace).toEqual(['receive update', 'bind update 运输', 'reply update 继续跟进运输。', 'run 运输', 'settle update']);
  expect(f.calls).toHaveLength(3);
});

it.each([
  [new AgentBotDecisionProblem('target', 'Missing activity'), 'target'],
  [new AgentBotDecisionProblem('scope', 'Missing authorization'), 'scope'],
  [new AgentBotRoutingUnavailable('Model did not finish'), 'routerModel'],
  [new AgentBotModelSwitchUnavailable(new Error('Codex account read timed out')), 'modelSwitch'],
])('persists the correct main-chat failure category for %s', async (error, issue) => {
  const h = queue();
  h.ports.decide = async () => { throw error; };
  h.ports.failRouting = vi.fn(async () => true);
  await h.submit('update');
  await vi.waitFor(() => expect(h.ports.failRouting).toHaveBeenCalledWith({ clientId: 'update', text: 'update' }, issue));
  expect(h.trace).toEqual(['receive update']);
});

it('keeps background observations silent when a user result in the same batch needs repair', async () => {
  const batch = (user: { reply?: string; actions: unknown[] }) => batchBlock([
    { event_id: 1, actions: [] },
    { event_id: 2, ...user },
  ]);
  const f = await classifier(batch({ actions: [] }), batch({ reply: '不客气。', actions: [] }));
  const inputs = [
    f.options('receipt', '已交付', { receipt: { rootId: '运输', messageId: 'delivery', depth: 1 } }),
    f.options('user', '谢谢'),
  ];
  const result = await routeAgentBotBatch(inputs);
  expect(result).toEqual([empty, { ...empty, reply: '不客气。' }]);
  expect(await routeAgentBotBatch(inputs)).toEqual(result);
  expect(f.calls).toHaveLength(2);
});

it('keeps only the latest execution on the routing skeleton', async () => {
  const f = await classifier(actionsBlock([{ tool: 'control_goal', goal_id: '采购', action: 'status' }], '我来查一下采购状态。'));
  const projects = Array.from({ length: 7 }, (_, id) => ({
    id: 'work-' + id, title: 'test', progress: 'step' + id, state: id === 0 ? 'waiting' as const : 'completed' as const,
  }));
  await routeAgentBotInput(f.options('u', '采购状态', { activities: [{ ...activities[0]!, goal: '甲'.repeat(250), conclusion: '乙'.repeat(250), projects }] }));
  const item = JSON.parse(f.calls[0]!).updated[0];
  expect(item.projects).toEqual([{ phase: 'completed', progress: 'step6' }]);
  expect(item.goal).toHaveLength(200);
  expect(item.note).toHaveLength(200);
});

it('offers an old split quote for one event only and keeps the checkpoint within the window', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const parts = [{ activityId: 'a', part: '甲' }, { activityId: 'b', part: '乙' }];
  const old = { id: 'old', role: 'user' as const, position: 1, rootIds: ['a', 'b'], parts, text: '甲乙' };
  const recent = Array.from({ length: 100 }, (_, i) => ({
    id: 'm' + i, role: 'assistant' as const, position: i + 2, rootIds: [], text: '信息', replyToClientId: 'old',
  }));
  const decision = actionsBlock([{
    tool: 'dispatch_task',
    goal_id: '采购',
    project_path: null,
    use_quote: true,
    context_goal_ids: ['采购'],
  }], '继续跟进采购。');
  const f = await classifier(decision, decision);
  const messages = [old, ...recent];
  const request = f.options('now', '继续', { messages, quotedMessage: old });
  expect(await routeAgentBotInput(request)).toMatchObject({ targets: [{ useQuote: true, context: { activities: ['采购'] } }] });
  const payload = JSON.parse(f.calls[0]!);
  expect(payload.ownerMessage.quotedReference).toMatchObject({ parts, rootIds: old.rootIds });
  expect(payload.messageUpdates[0]).not.toHaveProperty('replyToClientId');
  const file = (await readdir(request.directory))[0]!;
  const saved = JSON.parse(await readFile(path.join(request.directory, file), 'utf8'));
  expect(saved.windowFrom).toBe(72);
  expect(saved.offeredMessages).not.toHaveProperty('old');
  expect(f.samples[0]).toMatchObject({ windowCount: 30, floor: 72, anchorChars: f.calls[0]!.length });
});

it.each([[4100, 24], [5300, 18], [12000, 8]])('sends only the largest fitting recent window for %i tokens per message (%i rows)', async (length, count) => {
  const f = await classifier();
  const messages = Array.from({ length: 100 }, (_, i) => ({
    id: 'm' + i, role: 'assistant' as const, position: i + 1, rootIds: [], text: ' a'.repeat(length),
  }));
  await routeAgentBotInput(f.options('now', '继续', { messages }));
  expect(f.calls).toHaveLength(1);
  expect(f.samples).toMatchObject([{ windowCount: count, floor: 101 - count }]);
  expect(JSON.parse(f.calls[0]!).messageUpdates).toEqual(messages.slice(-count));
});

it('keeps a reduced window incremental and expands it again on compaction', async () => {
  const f = await classifier();
  const messages = Array.from({ length: 31 }, (_, i) => ({
    id: 'm' + i, role: 'assistant' as const, position: i + 1, rootIds: [], text: ' a'.repeat(12000),
  }));
  await routeAgentBotInput(f.options('first', '继续', { messages: messages.slice(0, -1) }));
  await routeAgentBotInput(f.options('second', '继续', { messages }));
  expect(JSON.parse(f.calls[1]!)).toMatchObject({ messageUpdates: [messages.at(-1)], removedMessages: [] });
  const shorter = messages.map(entry => ({ ...entry, text: 'ok' }));
  await routeAgentBotInput(f.options('third', '继续', { messages: shorter, takeCompaction: () => true }));
  expect(f.samples).toMatchObject([{ windowCount: 8 }, { windowCount: 8 }, { windowCount: 30 }]);
  expect(f.calls).toHaveLength(3);
});

it('reduces busy activity lists and limits compact turn indexes to thirty', async () => {
  const f = await classifier();
  const many = Array.from({ length: 21 }, (_, i) => ({ ...activities[0]!, id: 'a' + i, status: 'waiting' as const, conclusion: 'note' }));
  const turns = Array.from({ length: 50 }, (_, i) => ({ rootId: 'a0', inputId: 'u' + i, ownerText: 'text' }));
  await routeAgentBotInput(f.options('now', '继续', { activities: many, turns }));
  const payload = JSON.parse(f.calls[0]!);
  expect(payload.updated[0]).toEqual({ id: 'a0', goal: '采购', status: 'waiting' });
  expect(payload.turnUpdates).toHaveLength(30);
});

it('checks a legacy full ledger once and rolls forward without reporting window eviction as withdrawal', async () => {
  const { readdir, readFile, writeFile } = await import('node:fs/promises');
  const f = await classifier();
  const messages = Array.from({ length: 101 }, (_, i) => ({
    id: 'm' + i, role: 'assistant' as const, position: i + 1, rootIds: [], text: '正文',
  }));
  const first = f.options('first', '继续', { messages: messages.slice(0, 100) });
  await routeAgentBotInput(first);
  const file = path.join(first.directory, (await readdir(first.directory))[0]!);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  delete saved.positions;
  delete saved.windowSize;
  delete saved.windowFrom;
  await writeFile(file, JSON.stringify(saved));
  const legacyVisibleIds = vi.fn(async () => new Set(messages.map(message => message.id)));
  await routeAgentBotInput(f.options('second', '继续', { messages: messages.slice(1), legacyVisibleIds }));
  expect(JSON.parse(f.calls[1]!)).toMatchObject({ messageUpdates: [messages[100]], removedMessages: [] });
  expect(f.samples[1]).toMatchObject({ resumed: true, floor: 72, anchorChars: 0 });
  await routeAgentBotInput(f.options('third', '继续', { messages: messages.filter(message => message.id !== 'm80'), legacyVisibleIds }));
  expect(f.samples[2]).toMatchObject({ resumed: false, generation: 1 });
  expect(legacyVisibleIds).toHaveBeenCalledOnce();
});

it('keeps the current request when even the newest history entry exceeds the budget', async () => {
  const f = await classifier();
  const messages = [{ id: 'big', role: 'assistant' as const, position: 1, rootIds: [], text: ' a'.repeat(100_001) }];
  await routeAgentBotInput(f.options('now', '继续', { messages }));
  expect(f.calls).toHaveLength(1);
  expect(JSON.parse(f.calls[0]!).messageUpdates).toEqual([]);
  expect(f.samples).toMatchObject([{ windowCount: 0 }]);
});

it('never submits an oversized event even with no history to drop', async () => {
  const f = await classifier();
  await expect(routeAgentBotInput(f.options('now', ' a'.repeat(100_001)))).rejects.toThrow(/100k/);
  expect(f.calls).toHaveLength(0);
});


it('rejects a reply or action on a pinned system event', async () => {
  const f = await classifier(
    actionsBlock([{ tool: 'control_goal', goal_id: '采购', action: 'closeout', mode: 'now' }], '收尾'),
  );
  await expect(routeAgentBotInput(f.options('pinned', '把这个活动收尾、归档', {
    input: { clientId: 'pinned', text: '把这个活动收尾、归档', activityRootId: '采购' },
    pinnedActivityId: '采购',
  }))).rejects.toThrow(/System events cannot reply or execute actions/);
  const clean = await classifier('');
  expect(await routeAgentBotInput(clean.options('pinned-ok', '', {
    input: { clientId: 'pinned-ok', text: '', systemEvent: { activityId: '采购', action: 'restore' } },
  }))).toEqual(empty);
  const emptyFence = await classifier(actionsBlock([]));
  expect(await routeAgentBotInput(emptyFence.options('pinned-empty', '', {
    input: { clientId: 'pinned-empty', text: '', systemEvent: { activityId: '采购', action: 'restore' } },
  }))).toEqual(empty);
});

it('rejects raw JSON envelopes on main chat and repairs toward natural Markdown or cindy-actions', async () => {
  const f = await classifier(
    '{"targets":[{"activityId":"采购","intent":"closeout"}]}',
    actionsBlock([{ tool: 'control_goal', goal_id: '采购', action: 'closeout', mode: 'now' }], '已发起收尾并归档。'),
  );
  const result = await routeAgentBotInput(f.options('retry', '把这个活动收尾、归档'));
  expect(f.calls).toHaveLength(2);
  expect(JSON.parse(f.calls[1]!)).toMatchObject({ repair: expect.stringContaining('Do not return a raw JSON envelope.') });
  expect(JSON.parse(f.calls[1]!).repair).not.toContain('Fix the JSON');
  expect(result).toMatchObject({ targets: [{ activityId: '采购', intent: 'closeout', mode: 'now' }] });
});

const sessionTools = {
  sessionId: 'main', assistant: { name: '小助理' }, projects: ['/work'],
  tasks: [{ sessionId: 'S', title: '运输', activityId: '运输', projectPath: '/work', phase: 'working', queued: 0, url: 'cindy://session/S' }],
};

it('keeps follow-up proposals distinct from receipt routing and binds them to current finished work', async () => {
  const tasks = ['甲', '乙', '丙', '丁'].map(activityId => ({
    ...sessionTools.tasks[0]!, activityId, sessionId: `task-${activityId}`, phase: 'completed',
  }));
  const goals = tasks.map(({ activityId }) => ({
    id: activityId, kind: 'project' as const, goal: activityId, pendingInputs: [],
    followUp: { anchor: 'initial', revision: 7, state: activityId === '丙' ? 'paused' as const : 'waiting' as const },
  }));
  const followUps = tasks.map(({ activityId, sessionId }) => ({
    goal_id: activityId, task_id: activityId === '丁' ? 'task-甲' : sessionId, action: 'continue', summary: '前置提交已推送，核对交付',
    ...(activityId === '乙' && { new_session: true }),
  }));
  const receipt = { rootId: '甲', messageId: 'answer', depth: 1 };
  const fixture = await classifier(actionsBlock([{ tool: 'submit_follow_ups', follow_ups: followUps }]));
  const options = { activities: goals, sessionTools: { ...sessionTools, tasks }, receipt };
  const result = await routeAgentBotInput(fixture.options('event', '交付进度', options));
  expect(result).toMatchObject({ targets: [], followUps: [
    { rootId: '甲', anchor: 'initial', revision: 7, sessionId: 'task-甲' },
    { rootId: '乙', anchor: 'initial', revision: 7, sessionId: 'task-乙', newSession: true },
  ] });
  const observeFixture = await classifier('');
  expect(await routeAgentBotInput(observeFixture.options('observe', '进展', {
    ...options, receipt: { ...receipt, observeOnly: true },
  }))).toEqual(empty);
  const replyFixture = await classifier('不应该说话');
  await expect(routeAgentBotInput(replyFixture.options('bad-receipt', '进展', options))).rejects.toThrow(/reply/i);
});

it('applies follow-up decisions on the receipt queue even without legacy targets', async () => {
  const fixture = queue();
  const changes = ['采购', '运输'].map(rootId => ({
    rootId, action: 'continue' as const, summary: '核对交付', sessionId: rootId, anchor: '原始要求', revision: 1,
  }));
  fixture.ports.decide = async () => ({ ...empty, followUps: changes });
  fixture.ports.followUp = async (input, decisions, current) => {
    if (current()) fixture.trace.push(input.clientId + ' ' + decisions.map(item => item.rootId).join(' '));
  };
  await fixture.receipt('result');
  await vi.waitFor(() => expect(fixture.trace).toContain('skip result'));
  expect(fixture.trace).toEqual(['receive result', 'result 采购 运输', 'skip result']);
});

it('applies a same-batch user pause before automatic dispatch while leaving independent work alone', async () => {
  const fixture = queue();
  const change = { rootId: '运输', summary: '等提交', sessionId: 'S', anchor: 'request', revision: 1 };
  const applied: string[] = [];
  fixture.ports.decideBatch = async () => [
    { ...empty, followUps: [{ ...change, action: 'waiting' }] },
    { ...empty, followUps: [{ ...change, action: 'continue' }, { ...change, rootId: '采购', action: 'continue' }] },
    { ...empty, reply: '已暂停运输', followUps: [{ ...change, action: 'paused' }] },
  ];
  fixture.ports.followUp = async (_, changes) => {
    applied.push(...changes.map(item => item.rootId + ' ' + item.action));
  };
  await fixture.start();
  await fixture.receipt('waiting');
  await fixture.receipt('ready');
  await fixture.submit('pause');
  fixture.release.resolve();
  await vi.waitFor(() => expect(fixture.trace).toContain('skip pause'));
  expect(applied).toEqual(['采购 continue', '运输 paused']);
});

it('records a pause without dispatch and requires explicit resumption on the user work target', async () => {
  const goal = { id: '运输', kind: 'project' as const, goal: '运输', pendingInputs: [],
    followUp: { anchor: 'original', revision: 0, state: 'active' as const } };
  const followUps = [{ goal_id: '运输', action: 'paused', summary: '等我决定' }];
  const fixture = await classifier(actionsBlock([{ tool: 'submit_follow_ups', follow_ups: followUps }], '已暂停'));
  expect(await routeAgentBotInput(fixture.options('pause', '运输先别做', { activities: [goal], sessionTools })))
    .toMatchObject({ targets: [], followUps: [{ rootId: '运输', action: 'paused' }] });
  const options = { sessionTools, activities: [{ ...goal, followUp: { ...goal.followUp, state: 'paused' as const } }] };
  const dispatch = { tool: 'dispatch_task', goal_id: '运输', task_id: 'S' };
  const noResume = await classifier(actionsBlock([dispatch], '我会接着核对'));
  expect(await routeAgentBotInput(noResume.options('status', '进展呢', options))).toMatchObject({
    targets: [],
    actionFailures: [expect.objectContaining({ errorCode: 'PAUSED_GOAL' })],
  });
  const resume = await classifier(actionsBlock([{ ...dispatch, resume: true }], '已恢复继续核对。'));
  expect(await routeAgentBotInput(resume.options('resume', '继续核对', options)))
    .toMatchObject({ targets: [{ activityId: '运输', directSession: { sessionId: 'S' } }] });
});

it('keeps work followed by closeout and collaborative participants on direct execution routes', async () => {
  const fixture = await classifier(
    actionsBlock([{ tool: 'dispatch_task', goal_id: '运输', task_id: 'S', after_delivery: 'closeout' }], '开始修改并收尾。'),
    actionsBlock(['甲', '乙'].map((speakerLabel, index) => ({
      tool: 'dispatch_task',
      new_goal: { kind: 'question', title: speakerLabel },
      project_path: null,
      shared_request: true,
      speaker_label: speakerLabel,
      collaboration_mode: 'round_robin',
      collaboration_role: index ? 'participant' : 'moderator',
    })), '分别分析。'),
  );
  expect(await routeAgentBotInput(fixture.options('finish', '继续修改并收尾', { sessionTools }))).toMatchObject({
    targets: [{ activityId: '运输', directSession: { sessionId: 'S' }, afterDelivery: 'closeout' }],
  });
  expect(await routeAgentBotInput(fixture.options('group', '讨论运输方案', { sessionTools }))).toMatchObject({
    targets: ['甲', '乙'].map(speakerLabel => ({ speakerLabel, directSession: { projectPath: null } })),
  });
});

it('replays settled closeout reviews with nullable execution without weakening continuation scope', async () => {
  const review = { status: 'completed', summary: '验收完成。' };
  const fixture = await classifier(actionsBlock([{ tool: 'submit_review', review: { ...review, execution: null } }]));
  const options = () => fixture.options('goal-review:replay', '', { sessionTools,
    goalReview: { rootId: '运输', instructions: '核对收尾' } });
  await routeAgentBotInput(options());
  const replay = await routeAgentBotInput(options());
  expect(fixture.calls).toHaveLength(1);
  if (!('reply' in replay) || !replay.reply) throw new Error('Missing settled review');
  expect(readGoalCloseoutDecision(replay.reply, [])).toEqual(review);
  expect(readGoalCloseoutDecision(JSON.stringify(review), [])).toEqual(review);
  for (const execution of [false, 1, '', 'S']) {
    expect(() => readGoalCloseoutDecision(JSON.stringify({ ...review, execution }), ['S'])).toThrow();
  }
  for (const execution of [null, undefined, 1, 'unknown']) {
    expect(() => readGoalCloseoutDecision(JSON.stringify({ ...review, status: 'continue', execution }), ['S'])).toThrow();
  }
});

it('isolates a private review from user requests and refuses unauthorized follow-up work', async () => {
  const review = { status: 'pending', summary: '等用户确认。' };
  const fixture = await classifier(actionsBlock([{ tool: 'submit_review', review }]));
  const result = await routeAgentBotInput(fixture.options('review', '', { sessionTools,
    goalReview: { rootId: '运输', instructions: '核对收尾' } }));
  expect(JSON.parse(fixture.calls[0]!)).toMatchObject({ source: 'goal_review', rootId: '运输' });
  expect(result).toMatchObject({ targets: [], reply: JSON.stringify(review) });
  const badDispatch = await classifier(actionsBlock([{ tool: 'dispatch_task', goal_id: '运输', project_path: null }]));
  await expect(routeAgentBotInput(badDispatch.options('bad-review', '', { sessionTools,
    goalReview: { rootId: '运输', instructions: '核对收尾' } }))).rejects.toThrow(/cannot dispatch/i);
  const badText = await classifier('不应该直接说话', '不应该直接说话');
  await expect(routeAgentBotInput(badText.options('bad-review-text', '', { sessionTools,
    goalReview: { rootId: '运输', instructions: '核对收尾' } }))).rejects.toThrow(/submit_review/i);
  const follow = JSON.stringify({ status: 'continue', execution: 'S', summary: '补齐验收。' });
  expect(() => readGoalCloseoutDecision(follow, [])).toThrow();
  expect(readGoalCloseoutDecision(follow, ['S'])).toMatchObject({ execution: 'S' });
  expect(() => readGoalCloseoutDecision(JSON.stringify({ ...review, retain: true }), ['S'])).toThrow();
});

it('routes a new deliverable, separate diagnosis, screenshot supplement and advice through the same direct prompt', async () => {
  const start = (title: string, source: string, msgId: string) => actionsBlock([{
    tool: 'dispatch_task',
    new_goal: { kind: 'project', title },
    project_path: '/work',
    context_goal_ids: [source],
    context_message_ids: [msgId],
  }], '我会处理。');
  const decisions = await classifier(
    start('重写知识文档', 'architecture', 'answer-architecture'),
    start('调查执行失败', 'rewrite', 'answer-rewrite'),
    actionsBlock([{
      tool: 'dispatch_task',
      goal_id: 'diagnosis',
      task_id: 's-diagnosis',
      attachment_ids: ['input:1'],
    }], '我会结合截图调查。'),
    '要先迁移状态和授权职责。',
  );
  const history = [
    ['architecture', '讨论会话架构', '可以简化活动，但需要迁移状态和授权职责。'],
    ['rewrite', '重写知识文档', '重写失败，执行会话超时。'],
    ['diagnosis', '调查执行失败', '正在排查执行超时。'],
  ] as const;
  const route = (count: number, id: string, text: string, screenshot = false) => {
    const rows = history.slice(0, count);
    return routeAgentBotInput(decisions.options(id, text, {
      activities: rows.map(([id, goal]) => ({ id, goal, kind: 'project', pendingInputs: [] })),
      sessionTools: { ...sessionTools, tasks: rows.map(([activityId, title, result]) => ({
        ...sessionTools.tasks[0]!, activityId, title, sessionId: 's-' + activityId, result,
        phase: activityId === 'rewrite' ? 'failed' : 'working',
      })) },
      messages: rows.flatMap(([root, goal, answer], index) => [
        { id: root, position: index * 2 + 1, role: 'user' as const, rootIds: [root], text: goal },
        { id: 'answer-' + root, position: index * 2 + 2, role: 'assistant' as const, rootIds: [root], text: answer },
      ]),
      ...(screenshot && { attachments: [{ id: 'input:1', name: 'error.png', type: 'image', available: true }] }),
    }));
  };
  expect(await route(1, 'rewrite', '按刚才的讨论重写知识文档')).toMatchObject({
    targets: [{ directSession: { projectPath: '/work' }, context: { messages: ['answer-architecture'] } }],
  });
  expect(await route(2, 'diagnosis', '调查下是什么问题？')).toMatchObject({
    targets: [{ directSession: { projectPath: '/work' }, context: { activities: ['rewrite'], messages: ['answer-rewrite'] } }],
  });
  expect(await route(3, 'image', '调查下这个是什么错误，好像一直都有', true)).toMatchObject({
    targets: [{ activityId: 'diagnosis', directSession: { sessionId: 's-diagnosis' }, attachmentIds: ['input:1'] }],
  });
  expect(await route(3, 'advice', '活动 是不是可以干掉了？')).toMatchObject({ targets: [], reply: '要先迁移状态和授权职责。' });
  expect(decisions.prompts).toEqual(Array(4).fill(mainChatAssistantInstructions));
  expect(decisions.calls.map(call => JSON.parse(call).ownerMessage.lockedActivityId)).toEqual(Array(4).fill(undefined));
});

it('retains a locked destination and the exact authorized follow-up without inheriting unrelated evidence', async () => {
  const text = '按刚才的方案修改并验证费用公式，不要提交。';
  const fixture = await classifier(actionsBlock([{
    tool: 'dispatch_task',
    goal_id: '运输',
    task_id: 'S',
  }], '我会修改并验证，不提交。'));
  const options = fixture.options('fix', text, { sessionTools, input: { clientId: 'fix', text, activityRootId: '运输' },
    messages: [
      { id: 'prior', role: 'user', position: 1, text: '提交采购清单', rootIds: ['采购'] },
      { id: 'own', role: 'assistant', position: 2, text: '建议更正重复结转公式。', rootIds: ['运输'] },
    ] });
  const result = await routeAgentBotInput(options);
  expect(JSON.parse(fixture.calls[0]!).ownerMessage).toMatchObject({ text, lockedActivityId: '运输' });
  expect(result).toEqual({ reply: '我会修改并验证，不提交。', moveInputIds: [], targets: [
    { activityId: '运输', directSession: { sessionId: 'S' } },
  ] });
});

it('settles a replaced chat question with the later user answer exactly once across replay', async () => {
  const f = await classifier(batchBlock([
    { event_id: 1, actions: [], superseded_by: 3 },
    { event_id: 2, reply: '1000 克', actions: [] },
    { event_id: 3, reply: 'ZZ-289、JG-318', actions: [] },
  ]));
  const requests = [
    f.options('one', '列出两仓件数和批号', { sessionTools }),
    f.options('two', '一公斤多少克？', { sessionTools }),
    f.options('three', '更正第一条，只要两个批号', { sessionTools }),
  ];
  const expected = [empty, { ...empty, reply: '1000 克' }, { ...empty, reply: 'ZZ-289、JG-318' }];
  expect(await routeAgentBotBatch(requests)).toEqual(expected);
  expect(await routeAgentBotBatch(requests)).toEqual(expected);
  expect(await routeAgentBotInput(requests[0]!)).toEqual(empty);
  expect(f.calls).toHaveLength(1);
});

it.each(['self', 'receipt', 'dispatch', 'open', 'empty', 'stale', 'different-session'])(
  'rejects chat supersession with %s as replacement or a conflicting action', async kind => {
    const batch = batchBlock([
      { event_id: 1, actions: [], superseded_by: kind === 'self' ? 1 : 2, ...(kind === 'stale' && { reply: '旧答案' }) },
      {
        event_id: 2,
        reply: kind === 'empty' ? ' ' : '新答案',
        actions: kind === 'dispatch'
          ? [{ tool: 'dispatch_task', goal_id: '运输', project_path: null }]
          : kind === 'open'
            ? [{ tool: 'open_task', task_id: 'S' }]
            : [],
      },
    ]);
    const f = await classifier(batch, batch);
    await expect(routeAgentBotBatch([
      f.options('one', '列出件数', { sessionTools }),
      f.options('two', '只要批号', { sessionTools: kind === 'different-session' ? { ...sessionTools, sessionId: 'other' } : sessionTools,
        ...(kind === 'receipt' && { receipt: { rootId: '运输', messageId: 'result', depth: 1 } }) }),
    ])).rejects.toThrow();
  },
);

it('sends the assistant, project and task snapshot once, then only changed rows until compaction', async () => {
  const f = await classifier();
  const tasks = Array.from({ length: 80 }, (_, i) => ({
    ...sessionTools.tasks[0]!, sessionId: 'task-' + i, result: '用户确认后继续'.repeat(50),
  }));
  const initial = { ...sessionTools, tasks, assistant: { name: '小助理', memory: '历史'.repeat(1500) } };
  const send = async (tools: typeof initial, compacted = false) => {
    const count = f.calls.length;
    await routeAgentBotInput(f.options('input-' + count, '你好', {
      sessionTools: tools, takeCompaction: () => compacted,
    }));
    expect(f.calls).toHaveLength(count + 1);
    return JSON.parse(f.calls[count]!).sessionTools;
  };
  expect(await send(initial)).toEqual(initial);
  expect(await send(structuredClone(initial))).toBeUndefined();
  expect(f.calls[1]!.length).toBeLessThan(f.calls[0]!.length / 10);
  const first = { ...tasks[0]!, progress: '核对完毕', queued: 2 };
  const changed = { ...initial, tasks: [first, ...tasks.slice(2)] };
  expect(await send(changed)).toEqual({ taskUpdates: [first], removedTaskIds: ['task-1'] });
  const revised = { ...changed, projects: [], assistant: { name: '新名字', memory: '' } };
  expect(await send(revised)).toEqual({ projects: [], assistant: revised.assistant });
  expect(await send(revised, true)).toEqual(revised);
  expect(await send({ ...revised, tasks: [] })).toEqual({ tasks: [] });
});

it('keeps archived task identifiers in the prompt without repeating their full results', async () => {
  const f = await classifier('你好');
  const task = { ...sessionTools.tasks[0]!, archived: true, result: 'archived report body', progress: 'old progress' };
  await routeAgentBotInput(f.options('user', '你好', { sessionTools: { ...sessionTools, tasks: [task] } }));
  const [reference] = JSON.parse(f.calls[0]!).sessionTools.tasks;
  expect(reference).toMatchObject({ sessionId: task.sessionId, activityId: task.activityId, title: task.title, archived: true });
  expect(reference).not.toHaveProperty('progress');
  expect(reference).not.toHaveProperty('result');
});

it('never uses the cached task list as permission to open a removed task', async () => {
  const stale = actionsBlock([{ tool: 'open_task', task_id: 'S' }], '我来打开。');
  const f = await classifier('你好', stale);
  await routeAgentBotInput(f.options('first', '你好', { sessionTools }));
  const removed = await routeAgentBotInput(f.options('removed', '打开运输', {
    sessionTools: { ...sessionTools, tasks: [] },
  }));
  expect(removed).not.toHaveProperty('openSessionId');
  expect(removed).toMatchObject({ actionFailures: [expect.objectContaining({ tool: 'open_task' })] });
  expect(JSON.parse(f.calls[1]!).sessionTools).toEqual({ tasks: [] });
});

it('restores task listings after a private result starts a fresh context', async () => {
  const f = await classifier('你好', '周四交。', '你好');
  await routeAgentBotInput(f.options('first', '你好', { sessionTools }));
  await routeAgentBotInput(f.options('result', '', {
    sessionTools, takeCompaction: () => true, executionResult: { pending: [], results: [{
      parent: 'main', activityId: 'a', rootId: 'a', sessionId: 'S', title: '运输',
      revision: 1, failed: false, inputIds: ['first'], conclusion: '运输周四可交',
    }] },
  }));
  expect(JSON.parse(f.calls[1]!).sessionTools).toEqual({ assistant: sessionTools.assistant });
  await routeAgentBotInput(f.options('next', '你好', { sessionTools }));
  expect(JSON.parse(f.calls[2]!).sessionTools).toEqual({
    sessionId: 'main', projects: sessionTools.projects, tasks: sessionTools.tasks,
  });
});

it.each([
  '**结论** [依据](https://example.org/a_(b)?v=2#details) [全文](/repo/方案.md) [附录](artifacts/a.md) [定位](#details)',
  '[预览完整设计稿](file:///Users/demo/workspaces/cindy/artifacts/system-one-goal-follow-up-2026-12-19.md)',
  '[本机文件](file:///C:/My%20Documents/设计稿.md)',
])('keeps authored links intact in the public reply and its natural-text streaming preview: %s', reply => {
  const push = vi.fn();
  const preview = createDirectReplyPreview(['a'], push);
  preview.update(reply + '\n```cindy-actions\n{"actions":[{"tool":"open_task","task_id":"S"}]}\n```');
  expect(push.mock.calls).toEqual([['a', reply]]);
  expect(publicReply(reply)).toBe(reply);
});

it('preserves only normal link brackets alongside internal markers, images and malformed links', () => {
  const link = '[设计](./design.md)';
  for (const other of ['[SILENT]', '<private>', '[UI_ACTION_TRIGGER](a.md)', '![图](a.png)', '[脚本](javascript:alert(1))',
    '[共享](file://nas/share/a.md)', '[共享](file:////nas/share/a.md)', '[共享](file:///%2Fnas/share/a.md)',
    '[共享](file:///\\nas/share/a.md)', '[共享](file:///%5Cnas/share/a.md)', '[相对](file:note.md)',
    '[操作](cindy://action)', '[自定义](x://action)', '[未完](file', '[图片](data:image/png;base64,AA)', '[脚本](javascript&colon;alert)']) {
    const result = publicReply(link + ' ' + other);
    expect(result.startsWith(link)).toBe(true);
    expect(result.slice(link.length)).not.toMatch(/[\[\]<>]/);
  }
});

it('exposes natural Markdown preview before a direct decision finishes and hides trailing cindy-actions', async () => {
  const h = queue();
  const f = await classifier();
  const release = Promise.withResolvers<void>();
  const previewReply = vi.fn();
  const bind = vi.fn(h.ports.bind);
  h.ports.bind = bind;
  h.ports.decide = input => routeAgentBotInput(f.options(input.clientId, input.text, { sessionTools, previewReply,
    open: async (_, host) => ({
      id: 'draft', resumed: false, close: async () => {},
      async call() {
        host.emit({ type: 'text', data: '我会查' });
        host.emit({ type: 'text', data: '平台。\n' });
        await release.promise;
        host.emit({ type: 'text', data: '```cindy-actions\n{"actions":[{"tool":"dispatch_task","new_goal":{"kind":"question","title":"查平台"},"project_path":null}]}\n```' });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    }),
  }));
  try {
    await h.submit('user', { text: '查平台' });
    await vi.waitFor(() => expect(previewReply).toHaveBeenCalledWith('user', '我会查平台。'));
    expect(bind).not.toHaveBeenCalled();
    expect(h.trace).toEqual(['receive user']);
  } finally { release.resolve(); }
  await vi.waitFor(() => expect(h.trace).toContain('reply user 我会查平台。'));
  expect(bind).toHaveBeenCalledTimes(1);
  expect(h.trace.filter(item => item.startsWith('reply '))).toHaveLength(1);
});

it('hands off from a raw JSON draft to a corrected natural-text final answer without exposing raw JSON', async () => {
  const previewReply = vi.fn();
  const f = await classifier('{"reply":"先查草稿。","targets":', '请说明范围。');
  const options = f.options('broken', '查一下', { sessionTools, previewReply });
  const result = await routeAgentBotInput(options);
  expect(result).toMatchObject({ reply: '请说明范围。', targets: [] });
  expect(await routeAgentBotInput(options)).toEqual(result);
  expect(f.calls).toHaveLength(2);
  expect(previewReply).not.toHaveBeenCalled();
  expect(JSON.parse(f.calls[1]!).repair).toContain('Do not return a raw JSON envelope.');
});

it('clears preview when a streamed natural reply fails repair after becoming empty', async () => {
  const previewReply = vi.fn();
  const f = await classifier('   ', '');
  await expect(routeAgentBotInput(f.options('pending', '只读核对', {
    sessionTools, previewReply,
  }))).rejects.toThrow(/disposition/);
  expect(previewReply).not.toHaveBeenCalled();
});

it('hides raw JSON envelopes in createDirectReplyPreview', () => {
  const push = vi.fn();
  const preview = createDirectReplyPreview(['a'], push);
  for (const text of ['{"reply":"unfinished', '{"targets":[]}', '```json\n{"reply":"raw"}\n```']) {
    preview.update(text);
  }
  expect(push).not.toHaveBeenCalled();
  preview.update('正常答复。\n```cindy-actions\n{"actions":[]');
  expect(push).toHaveBeenCalledWith('a', '正常答复。');
});

it.each([false, true])('answers once before both tasks and preserves attachment ownership, repair %s', async repair => {
  const h = queue();
  const previewReply = vi.fn();
  const reply = '我会查两边的限制。';
  const decision = actionsBlock([
    { tool: 'dispatch_task', new_goal: { kind: 'question', title: '平台' }, project_path: null, part: '查平台', attachment_ids: ['input:1'] },
    { tool: 'dispatch_task', new_goal: { kind: 'project', title: '项目' }, project_path: '/work', part: '查项目', attachment_ids: [] },
  ], reply);
  const f = repair ? await classifier('{"targets":[]}', decision) : await classifier(decision);
  const release = Promise.withResolvers<void>();
  const run = vi.fn(async (batch: Parameters<typeof h.ports.run>[0]) => {
    h.trace.push('execute ' + batch.rootId);
    await release.promise;
    return { publicationHandled: true as const, dispatched: true as const };
  });
  h.ports.run = run;
  h.ports.decide = async input => input.clientId === 'other' ? { ...empty, reply: '随时可以问。' } :
    routeAgentBotInput(f.options('a', input.text, { sessionTools, previewReply,
      attachments: [{ id: 'input:1', name: 'example.png', available: true, type: 'image' }] }));
  const bind = vi.fn(h.ports.bind);
  h.ports.bind = bind;
  try {
    await h.submit('a', { text: '查平台，查项目' });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(f.calls).toHaveLength(repair ? 2 : 1);
    expect(h.trace.filter(item => item.startsWith('reply a '))).toEqual(['reply a ' + reply]);
    expect(bind).toHaveBeenCalledTimes(1);
    expect(bind.mock.calls[0]?.[2]).toMatchObject([
      { directSession: { projectPath: null }, attachmentIds: ['input:1'] },
      { directSession: { projectPath: '/work' }, attachmentIds: [] },
    ]);
    expect(h.trace.indexOf('reply a 我会查两边的限制。')).toBeGreaterThan(-1);
    expect(h.trace.indexOf('reply a 我会查两边的限制。')).toBeLessThan(h.trace.indexOf('execute a'));
    await h.submit('other');
    await vi.waitFor(() => expect(h.trace).toContain('reply other 随时可以问。'));
  } finally { release.resolve(); }
  await vi.waitFor(() => expect(h.trace.filter(t => t === 'settle a')).toHaveLength(2));
});

it('keeps a supplement on the direct route while the first session is still being created', async () => {
  const h = queue();
  const f = await classifier(
    actionsBlock([{ tool: 'dispatch_task', new_goal: { kind: 'question', title: '查平台' }, project_path: null }], '我会查。'),
    actionsBlock([{ tool: 'dispatch_task', goal_id: 'first' }], '按新截图核对。'),
  );
  h.ports.decide = async (input, available) =>
    routeAgentBotInput(f.options(input.clientId, input.text, { sessionTools, activities: available }));
  const bind = vi.fn(h.ports.bind);
  h.ports.bind = bind;
  h.ports.run = async batch => {
    batch.markToolStarted();
    h.trace.push('execute ' + batch.rootId);
    await h.release.promise;
    return { publicationHandled: true, dispatched: true };
  };
  try {
    await h.submit('first', { text: '查平台' });
    await vi.waitFor(() => expect(h.trace).toContain('execute first'));
    await h.submit('second', { text: '按新截图核对' });
    await vi.waitFor(() => expect(bind.mock.calls[1]?.[2]?.[0]).toMatchObject({
      rootId: 'first', directSession: { current: true },
    }));
    expect(h.trace.filter(item => item === 'execute first')).toHaveLength(1);
  } finally { h.release.resolve(); }
  await vi.waitFor(() => expect(h.trace).toContain('settle second'));
  expect(h.trace.filter(item => item === 'execute first')).toHaveLength(2);
});

it('finishes every isolated decision after a failed batch even when another user message arrives', async () => {
  const h = queue();
  const steer = vi.fn();
  h.ports.decideBatch = async () => { throw new Error('invalid batch'); };
  const decide = h.ports.decide;
  h.ports.decide = async (...args) => {
    if (args[0].clientId === 'a') {
      const release = h.duplex.onDecision(h.ports.sessionId, steer);
      try { await h.submit('extra'); } finally { release(); }
    }
    return decide(...args);
  };
  await h.start();
  await h.submit('a');
  await h.submit('b');
  h.release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('skip extra'));
  expect(steer).not.toHaveBeenCalled();
  expect(h.trace.filter(item => item.startsWith('skip '))).toEqual(['skip busy', 'skip a', 'skip b', 'skip extra']);
});

it('uses a goal reference only as evidence and can answer or update a different goal', async () => {
  const goalUpdate = { title: '修复运输延误', description: '根据排查结果调整运输计划并验证交付时间。' };
  const model = await classifier(
    '依据现有记录可以判断。',
    actionsBlock([
      { tool: 'manage_goal', action: 'update', goal_id: '运输', title: goalUpdate.title, description: goalUpdate.description },
      { tool: 'dispatch_task', goal_id: '运输', task_id: 'S' },
    ], '我会调整计划。'),
    actionsBlock([
      { tool: 'dispatch_task', goal_id: '运输', project_path: '/work', context_message_ids: ['shipment'] },
    ], '我会单独复核。'),
  );
  const decide = (clientId: string, text: string) => routeAgentBotInput(model.options(clientId, text, {
    sessionTools, input: { clientId, text, referencedGoalId: '采购' },
    messages: [
      { id: 'shipment', role: 'assistant', text: '已确定运输延误原因。', position: 1, rootIds: ['运输'] },
      { id: 'order', role: 'assistant', text: '采购结论。', position: 2, rootIds: ['采购'] },
    ],
  }));
  expect(await decide('answer', '现有信息够了吗？')).toMatchObject({ targets: [] });
  expect(JSON.parse(model.calls[0]!).ownerMessage).toEqual({ clientId: 'answer', text: '现有信息够了吗？', referencedGoalId: '采购' });
  expect(await decide('change', '修复运输延误')).toMatchObject({ targets: [{ activityId: '运输', goalUpdate, directSession: { sessionId: 'S' } }] });
  expect(await decide('review', '另开会话复核运输')).toMatchObject({ targets: [
    { activityId: '运输', directSession: { projectPath: '/work' }, context: { messages: ['shipment'] } },
  ] });
});

it('requires explicit scope for the first execution of a historical goal and preserves the goal ID', async () => {
  const fixture = await classifier(
    actionsBlock([{ tool: 'dispatch_task', goal_id: '采购' }], '我会核实。'),
    actionsBlock([{ tool: 'dispatch_task', goal_id: '采购', project_path: '/work' }], '我会核实。'),
  );
  const rejected = await routeAgentBotInput(fixture.options('verify-missing', '查项目里的采购逻辑', { sessionTools }));
  expect(rejected).toMatchObject({ targets: [], actionFailures: [expect.objectContaining({ errorCode: 'INVALID_ARGS' })] });
  expect(await routeAgentBotInput(fixture.options('verify-ok', '查项目里的采购逻辑', { sessionTools }))).toMatchObject({
    targets: [{ activityId: '采购', directSession: { projectPath: '/work' } }],
  });
});

it('limits continuation to the assigned session and keeps native steer opt-in', async () => {
  const f = await classifier(
    actionsBlock([{ tool: 'dispatch_task', goal_id: '运输', task_id: 'S', delivery: 'steer' }], '我会补充给运输。'),
    actionsBlock([{ tool: 'dispatch_task', goal_id: '运输', task_id: 'someone-else' }], '收到'),
    actionsBlock([{ tool: 'dispatch_task', goal_id: '运输', task_id: 'S', message: 'overwrite' }], '收到'),
  );
  expect(await routeAgentBotInput(f.options('supplement', '运输提前一天', { sessionTools }))).toMatchObject({
    targets: [{ directSession: { sessionId: 'S', delivery: 'steer' } }],
  });
  expect(JSON.parse(f.calls[0]!).sessionTools.tasks[0].sessionId).toBe('S');
  expect(await routeAgentBotInput(f.options('bad-1', '运输提前一天', { sessionTools }))).toMatchObject({
    targets: [], actionFailures: [expect.objectContaining({ errorCode: 'NOT_FOUND' })],
  });
  expect(await routeAgentBotInput(f.options('bad-2', '运输提前一天', { sessionTools }))).toMatchObject({
    targets: [], actionFailures: [expect.objectContaining({ errorCode: 'INVALID_ARGS' })],
  });
});

it('batches a correction admitted during cold open without sending the obsolete request', async () => {
  const h = queue();
  const f = await classifier();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const previewReply = vi.fn();
  const call = vi.fn();
  const pool = createAgentBotRoutingRuntimePool();
  const close = vi.fn(async () => {});
  h.ports.decide = async input => routeAgentBotInput(f.options(input.clientId, input.text, {
    sessionTools, previewReply, onDecision: steer => h.duplex.onDecision(h.ports.sessionId, steer),
    open: async (_, host) => pool.open('chat', undefined, host, async active => {
      entered.resolve();
      await release.promise;
      return { id: 'cold', resumed: false, close,
        async call(method) {
          call(method);
          active.emit({ type: 'text', data: JSON.stringify({ ...empty, reply: 'stale' }) });
          active.emit({ type: 'turn_end', data: { status: 'completed' } });
        },
      };
    }, 'model'),
  }));
  await h.submit('old');
  await entered.promise;
  await h.submit('correction');
  release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('skip correction'));
  const host = { signal: new AbortController().signal, emit: vi.fn(), invoke: vi.fn() };
  const reused = await pool.open('chat', undefined, host, async () => { throw new Error('unexpected second startup'); }, 'model');
  expect(reused.routingRuntime).toBe('prepared');
  await reused.close();
  expect(close).toHaveBeenCalledOnce();
  expect(call).not.toHaveBeenCalled();
  expect(previewReply).not.toHaveBeenCalled();
  expect(h.batches).toEqual([['old', 'correction']]);
  expect(h.trace.filter(item => item === 'skip old')).toHaveLength(1);
});

it.each([{ replyToClientId: 'other' }, { text: 'x'.repeat(48_000) }])(
  'does not interrupt a cold decision for a message that cannot join it (%#)', async next => {
    const h = queue();
    const steer = vi.fn();
    h.ports.decide = async input => {
      if (input.clientId === 'first') {
        await h.submit('next', next);
        h.duplex.onDecision(h.ports.sessionId, steer)();
      }
      return empty;
    };
    await h.submit('first');
    await vi.waitFor(() => expect(h.trace).toContain('skip next'));
    expect(h.trace.filter(item => item.startsWith('skip '))).toEqual(['skip first', 'skip next']);
    expect(steer).not.toHaveBeenCalled();
  },
);

it.each([true, false])('reconsiders an unfinished draft with the new message once, steer available %s', async supported => {
  const h = queue();
  const f = await classifier();
  const methods: string[] = [];
  const previewReply = vi.fn();
  const entered = Promise.withResolvers<void>();
  h.ports.decide = async input => routeAgentBotInput(f.options(input.clientId, input.text, { sessionTools,
    previewReply,
    onDecision: steer => h.duplex.onDecision(h.ports.sessionId, steer),
    open: async (_, host) => ({
      id: 'active', resumed: false, close: async () => {},
      async call(method) {
        methods.push(method);
        if (method === 'send') {
          host.emit({ type: 'text', data: '暂定周五。' });
          return entered.resolve();
        }
        if (!supported) throw new Error('unsupported');
        host.emit({ type: 'text', data: 'stale' });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    }),
  }));
  await h.submit('old');
  await entered.promise;
  await h.submit('correction');
  await vi.waitFor(() => expect(h.trace).toContain('skip correction'));
  expect(methods).toEqual(['send', 'steer']);
  expect(h.batches).toEqual([['old', 'correction']]);
  expect(previewReply.mock.calls).toEqual([['old', '暂定周五。'], ['old']]);
  expect(h.trace).not.toContain('reply old stale');
  expect(h.trace.filter(item => item === 'skip old')).toHaveLength(1);
});

it('lets the user chat while a fast result waits for its sibling dispatch to be registered', async () => {
  const h = queue();
  h.ports.decide = async input => input.clientId === 'pair' ? {
    reply: '我查完一起说。', moveInputIds: [],
    targets: ['平台', '项目'].map(goal => ({ new: { kind: 'question' as const, goal }, directSession: { projectPath: null } })),
  } : { ...empty, reply: '还在查。' };
  h.ports.run = async batch => {
    batch.markToolStarted();
    if (batch.rootId !== 'pair') await h.release.promise;
    return { publicationHandled: true, dispatched: true };
  };
  await h.submit('pair');
  await vi.waitFor(() => expect(h.trace).toContain('settle pair'));
  const summarize = vi.fn(async () => {});
  const review = h.duplex.review(h.ports.sessionId, summarize, ['pair']);
  try {
    await h.submit('other');
    await vi.waitFor(() => expect(h.trace).toContain('reply other 还在查。'));
    expect(summarize).not.toHaveBeenCalled();
  } finally { h.release.resolve(); }
  await review;
  expect(summarize).toHaveBeenCalledTimes(1);
});

it('interrupts private synthesis for owner messages then revisits the result', async () => {
  const h = queue();
  const entered = Promise.withResolvers<void>();
  const review = h.duplex.review('batch', async signal => {
    if (h.trace.includes('skip correction')) { h.trace.push('revised'); return; }
    entered.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  });
  await entered.promise;
  await h.submit('correction');
  await review;
  expect(h.trace.at(-1)).toBe('revised');
});

it('keeps task conversations in one private review stream and rejects redispatch', async () => {
  const review = { disposition: 'silent', progress: '已核实金额' };
  const fixture = await classifier(
    actionsBlock([{ tool: 'submit_review', ...review }]),
    actionsBlock([{ tool: 'submit_review', ...review }]),
  );
  for (const source of ['execution_user_input', 'execution_result'] as const) {
    const conversation = { source, sessionId: 'S', inputId: 'local', text: '直接核实', attachments: [],
      ...(source === 'execution_result' && { outcome: 'completed' as const, answer: '153' }) };
    const goalReview = { rootId: '运输', instructions: 'Review', conversation };
    const route = await routeAgentBotInput(fixture.options(source, '', { sessionTools, goalReview }));
    expect(route).toMatchObject({ targets: [], reply: JSON.stringify(review) });
    expect(JSON.parse(fixture.calls.at(-1)!)).toMatchObject({ source, conversation });
    const bad = actionsBlock([{ tool: 'dispatch_task', goal_id: '运输', task_id: 'S' }]);
    const unsafe = await classifier(bad, bad);
    await expect(routeAgentBotInput(unsafe.options('unsafe', '', { sessionTools, goalReview }))).rejects.toThrow();
  }
  expect(fixture.prompts).toEqual([mainChatAssistantInstructions, mainChatAssistantInstructions]);
});

it('can answer a follow-up from silent task context after a fresh start without sending work', async () => {
  const conversation = { source: 'execution_result' as const, sessionId: 'S', inputId: 'local', text: '重新核对',
    attachments: [], outcome: 'completed' as const, answer: '金额为 157，未上线' };
  const fixture = await classifier('校正后是 157，尚未上线。');
  const route = await routeAgentBotInput(fixture.options('ask', '现在的金额是多少？', {
    sessionTools: { ...sessionTools, tasks: [{ ...sessionTools.tasks[0]!, conversation }] },
  }));
  expect(JSON.parse(fixture.calls[0]!)).toMatchObject({ sessionTools: { tasks: [{ conversation }] } });
  expect(route).toMatchObject({ targets: [], reply: '校正后是 157，尚未上线。' });
});

it('accepts direct Markdown synthesis or hold_result and rejects invalid execution result outputs', async () => {
  const result = { parent: 'main', activityId: 'a', rootId: 'a', sessionId: 'S', title: '运输',
    revision: 3, failed: false, inputIds: ['a'], conclusion: '第一批周四交' };
  for (const pending of [['b'], []]) {
    const output = pending.length ? actionsBlock([{ tool: 'hold_result' }]) : '周四交。';
    const expected = pending.length ? { targets: [], hold: true } : { reply: '周四交。', targets: [] };
    const f = await classifier(output);
    const previewReply = vi.fn();
    const options = f.options('review', '', { sessionTools, previewReply, executionResult: { pending, results: [result] } });
    expect(await routeAgentBotInput(options)).toMatchObject(expected);
    expect(previewReply).not.toHaveBeenCalled();
    expect(JSON.parse(f.calls[0]!)).toMatchObject({ source: 'execution_result', results: [result] });
  }
  for (const output of [
    actionsBlock([{ tool: 'dispatch_task', new_goal: { kind: 'project', title: 'bad' }, project_path: '/work' }]),
    actionsBlock([{ tool: 'hold_result' }]),
    actionsBlock([{ tool: 'hold_result' }], '多余文字'),
  ]) {
    const f = await classifier(output, output);
    await expect(routeAgentBotInput(f.options('review', '', { sessionTools, executionResult: { pending: [], results: [result] } }))).rejects.toThrow();
  }
});

it('repairs a raw JSON execution result envelope into natural Markdown while preserving formatting', async () => {
  const result = { parent: 'main', activityId: 'a', rootId: 'a', sessionId: 'S', title: '核验',
    revision: 4, failed: false, inputIds: ['a'], conclusion: '均已生效' };
  const draft = '核验完成：**两项均已生效**。\n\n- 条件式收尾：已清零\n- 按需工作树：`create_task_worktree` 已生效';
  const f = await classifier(
    JSON.stringify({ review: { disposition: 'publish', reply: '周四交。' } }),
    draft,
  );
  const route = await routeAgentBotInput(f.options('review-md', '', {
    sessionTools, executionResult: { pending: [], results: [result] },
  }));
  expect(route).toMatchObject({ targets: [], reply: draft });
  expect(f.calls).toHaveLength(2);
  const repair = JSON.parse(f.calls[1]!).repair as string;
  expect(repair).toContain('natural Markdown text (no JSON wrapper)');
  expect(repair).toContain('blank-line paragraph breaks');
  expect(repair).toContain('bullet/numbered lists');
  expect(repair).toContain('bold');
  expect(repair).toContain('inline code');
  expect(repair).toContain('hold_result');
});

it('opens only a task in the trusted assistant snapshot and never acts on a receipt', async () => {
  const output = actionsBlock([{ tool: 'open_task', task_id: 'S' }], '打开运输。');
  const f = await classifier(output);
  expect(await routeAgentBotInput(f.options('view', '打开运输', { sessionTools }))).toMatchObject({ openSessionId: 'S' });
  const receipt = { rootId: '采购', messageId: 'result', depth: 1 };
  const receiptBad = await classifier(output);
  await expect(routeAgentBotInput(receiptBad.options('receipt', '打开运输', { sessionTools, receipt }))).rejects.toThrow(/reply/i);
  const receiptOnlyAction = await classifier(actionsBlock([{ tool: 'open_task', task_id: 'S' }]));
  await expect(routeAgentBotInput(receiptOnlyAction.options('receipt-action', '打开运输', { sessionTools, receipt }))).rejects.toThrow(/not allowed/i);
  const invalid = await classifier(output);
  const invalidResult = await routeAgentBotInput(invalid.options('not-owned', '打开运输', { sessionTools: { ...sessionTools, tasks: [] } }));
  expect(invalidResult).not.toHaveProperty('openSessionId');
  expect(invalidResult).toMatchObject({ actionFailures: [expect.objectContaining({ tool: 'open_task' })] });
});

it('binds a same-batch supplement to the new execution with no guessed session id', async () => {
  const f = await classifier(batchBlock([
    {
      event_id: 1,
      reply: '我查一下。',
      actions: [{ tool: 'dispatch_task', new_goal: { kind: 'question', title: '平台' }, project_path: null }],
    },
    {
      event_id: 2,
      reply: '只看今年。',
      actions: [{ tool: 'dispatch_task', goal_id: '@1.1' }],
    },
  ]));
  const results = await routeAgentBotBatch([f.options('a', '查平台', { sessionTools }), f.options('b', '只看今年', { sessionTools })]);
  expect(results[1]).toMatchObject({ targets: [{ activityId: 'a', directSession: { current: true } }] });
});


it('repairs missing project ownership before dispatching a discussion with its screenshot', async () => {
  const text = '结合截图评估 Cindy 目标页的布局，只讨论，不改代码。';
  const reply = '我会请 Cindy 项目的执行会话评估这个布局。';
  const task = { tool: 'dispatch_task', after_delivery: 'deliver', new_goal: { kind: 'question', title: '评估目标页布局' },
    instruction: text, attachment_ids: ['input:1'] };
  const f = await classifier(actionsBlock([{ tool: 'request_decision' }], reply),
    actionsBlock([task]), actionsBlock([{ ...task, project_path: '/work/cindy' }]));
  const request = f.options('layout', text, {
    sessionTools: { ...sessionTools, projects: ['/work', '/work/cindy'] },
    attachments: [{ id: 'input:1', name: 'layout.png', available: true, type: 'image' }],
  });
  const answer = await routeAgentBotInput({ ...request, scope: ['answer'], dialogue: [] });
  expect(answer).toMatchObject({ reply, needsDecision: true, targets: [] });
  const decision = await routeAgentBotInput({ ...request, assistantReply: reply });
  expect(decision).toMatchObject({ targets: [{ directSession: { projectPath: '/work/cindy' },
    instruction: text, afterDelivery: 'deliver', attachmentIds: ['input:1'] }] });
  expect(decision).not.toHaveProperty('reply');
  expect(f.calls).toHaveLength(3);
  expect(f.calls[2]).toContain('project_path');
  expect(f.prompts[0]).toContain('request_decision');
  expect(f.prompts[1]).toBe(mainChatAssistantInstructions);
});

it('does not infer a workspace from question kind after a failed repair', async () => {
  const invalid = actionsBlock([{ tool: 'dispatch_task', after_delivery: 'deliver', new_goal: { kind: 'question', title: '评审页面' },
    instruction: '评审项目页面。' }]);
  const f = await classifier(invalid, invalid);
  await expect(routeAgentBotInput(f.options('review', '评审项目页面。', {
    sessionTools, assistantReply: '我会请执行会话评审页面。',
  }))).rejects.toThrow(/project_path/);
  expect(f.calls).toHaveLength(2);
});

it('routes non-project advice to a separate Bot session despite a recent project task', async () => {
  const instruction = '给我一份个人读书计划。';
  const f = await classifier(actionsBlock([{ tool: 'dispatch_task', after_delivery: 'deliver', new_goal: { kind: 'question', title: '读书计划' },
    project_path: null, instruction }]));
  const decision = await routeAgentBotInput(f.options('personal', instruction, {
    sessionTools, assistantReply: '我会请执行会话拟一份读书计划。',
  }));
  expect(decision).toMatchObject({ targets: [{ new: { goal: '读书计划' }, afterDelivery: 'deliver', directSession: { projectPath: null }, instruction }] });
  expect(f.calls).toHaveLength(1);
});

it('explains a prior conclusion directly and delegates only the new assessment on follow-up', async () => {
  const explanation = '上次建议保留列表，方便比较多条记录。';
  const instruction = '再评估运输项目的抽屉方案，先不实施。';
  const reply = explanation + '我会请原任务评估新方案。';
  const f = await classifier(explanation, actionsBlock([{ tool: 'request_decision' }], reply),
    actionsBlock([{ tool: 'dispatch_task', after_delivery: 'deliver', goal_id: '运输', task_id: 'S', instruction }]));
  const first = await routeAgentBotInput(f.options('recap', '上次给的理由是什么？', { sessionTools, dialogue: [] }));
  expect(first).toMatchObject({ reply: explanation, targets: [] });
  expect(first).not.toHaveProperty('needsDecision');
  const next = f.options('follow', '重复一下理由，' + instruction, { sessionTools });
  const answer = await routeAgentBotInput({ ...next, dialogue: [] });
  expect(answer).toMatchObject({ needsDecision: true, reply, targets: [] });
  const decision = await routeAgentBotInput({ ...next, scope: ['dispatch'], assistantReply: reply });
  expect(decision).toMatchObject({ targets: [{ activityId: '运输', directSession: { sessionId: 'S' }, instruction }] });
});

it('separates a public answer from the private decision and preserves the full amended execution request', async () => {
  const f = await classifier('OK\n' + actionsBlock([{ tool: 'request_decision' }]), batchBlock([
    { event_id: 1, actions: [{ tool: 'dispatch_task', after_delivery: 'deliver', new_goal: { kind: 'question', title: '核对依赖' },
      project_path: null, instruction: '核对文件，只交报告。' }] },
    { event_id: 2, actions: [] },
  ]));
  const first = f.options('first', '新建目标核对依赖', { sessionTools });
  const answer = await routeAgentBotInput({ ...first, scope: ['answer'], dialogue: [] });
  expect(answer).toMatchObject({ reply: 'OK', needsDecision: true, targets: [] });
  const decisions = await routeAgentBotBatch([{ ...first, assistantReply: 'OK' },
    f.options('second', '只交报告', { sessionTools, assistantReply: '只做检查。' })]);
  expect(JSON.parse(f.calls[1]!).events.map((event: { assistantReply: string }) => event.assistantReply)).toEqual(['OK', '只做检查。']);
  expect(decisions[0]).toMatchObject({ targets: [{ instruction: '核对文件，只交报告。' }] });
  expect(decisions[1]).toMatchObject({ targets: [] });
  expect(decisions.some(row => 'reply' in row && row.reply)).toBe(false);
});

it('repairs a pending dispatch that reattaches superseded messages as constraints', async () => {
  const original = '新建目标，委托核对编号 A，只读。';
  const correction = '改用编号 B。';
  const dispatch = { tool: 'dispatch_task', after_delivery: 'deliver', new_goal: { kind: 'question', title: '核对' },
    project_path: null, instruction: '只读核对编号 B。' };
  const merged = (action: typeof dispatch & { constraints?: string[] }) => batchBlock([
    { event_id: 1, actions: [action] }, { event_id: 2, actions: [] },
  ]);
  const f = await classifier(merged({ ...dispatch, constraints: [original, correction] }), merged(dispatch));
  const decisions = await routeAgentBotBatch([
    f.options('first', original, { sessionTools, assistantReply: '会安排核对。' }),
    f.options('second', correction, { sessionTools, assistantReply: '改用 B。' }),
  ]);
  expect(f.calls).toHaveLength(2);
  expect(f.calls[1]).toContain('omit constraints');
  expect(decisions).toMatchObject([{ targets: [{ instruction: dispatch.instruction }] }, { targets: [] }]);
});

it('accepts a batch envelope for a single pending request only when the entry matches', async () => {
  const actions = [{ tool: 'dispatch_task', after_delivery: 'deliver', new_goal: { kind: 'question', title: '核对' },
    project_path: null, instruction: '核对附件。' }];
  const single = batchBlock([{ event_id: 1, actions }]);
  const f = await classifier(single);
  const result = await routeAgentBotInput(f.options('current', '核对附件', { sessionTools, assistantReply: '会核对。' }));
  expect(result).toMatchObject({ targets: [{ instruction: '核对附件。' }] });
  expect(f.calls).toHaveLength(1);
  for (const invalid of [
    batchBlock([{ event_id: 'previous', actions }]),
    batchBlock([{ event_id: 1, actions }, { event_id: 2, actions }]),
    batchBlock([{ event_id: 1, actions: [] }]),
    batchBlock([{ event_id: 1, actions, reply: 'again' }]),
  ]) {
    const bad = await classifier(invalid, invalid);
    await expect(routeAgentBotInput(bad.options('current', '核对附件', { sessionTools, assistantReply: '会核对。' }))).rejects.toThrow();
  }
});

it('never executes a write proposal in dialogue or forwards raw management text for a missing instruction', async () => {
  const invalid = actionsBlock([{ tool: 'dispatch_task', new_goal: { kind: 'question', title: '核对' }, project_path: null }]);
  const f = await classifier('OK\n' + invalid, 'OK\n' + invalid, invalid, invalid);
  await expect(routeAgentBotInput(f.options('x', '检查', { sessionTools, dialogue: [] }))).rejects.toThrow();
  await expect(routeAgentBotInput(f.options('y', '新建目标并委托', { sessionTools, assistantReply: 'OK' }))).rejects.toThrow();
});

it('repairs invalid goal-loop fields before storing the review and replays only the valid result', async () => {
  const valid = { action: 'retry', summary: '还缺第二轮证据' };
  const f = await classifier(actionsBlock([{ tool: 'submit_review', review: { ...valid, retryTarget: { sessionId: 'x' } } }]),
    actionsBlock([{ tool: 'submit_review', review: valid }]));
  const input = f.options('review-check', '', { sessionTools,
    goalReview: { rootId: '运输', instructions: '核对', validate: readAgentBotGoalLoopDecision } });
  expect(await routeAgentBotInput(input)).toMatchObject({ reply: JSON.stringify(valid) });
  expect(await routeAgentBotInput(input)).toMatchObject({ reply: JSON.stringify(valid) });
  expect(f.calls).toHaveLength(2);
});

it('repairs an omitted dispatch policy before creating a new project review and rejects a repeated omission', async () => {
  const text = '查看当前目标列表，讨论筛选方案';
  const task = { tool: 'dispatch_task', new_goal: { kind: 'project', title: '讨论筛选方案' },
    project_path: '/work', instruction: text };
  const incomplete = actionsBlock([task]);
  const f = await classifier(incomplete, actionsBlock([{ ...task, after_delivery: 'deliver' }]));
  const options = { sessionTools, assistantReply: '我会请项目执行会话查看。' };
  expect(await routeAgentBotInput(f.options('review', text, options))).toMatchObject({
    targets: [{ afterDelivery: 'deliver', directSession: { projectPath: '/work' } }],
  });
  expect(f.calls[1]).toContain('after_delivery');
  const bad = await classifier(incomplete, incomplete);
  await expect(routeAgentBotInput(bad.options('review', text, options))).rejects.toThrow();
});

it('keeps review and implementation policies independent across batch repairs', async () => {
  const inspect = { tool: 'dispatch_task', after_delivery: 'deliver', new_goal: { kind: 'project', title: '审查' },
    project_path: '/work', instruction: '只审查布局。' };
  const change = { ...inspect, new_goal: { kind: 'project', title: '修复' },
    after_delivery: 'closeout_and_archive', instruction: '检查并修复导出。' };
  const batch = (review: typeof inspect) => batchBlock([
    { event_id: 1, actions: [review] }, { event_id: 2, actions: [change] },
  ]);
  const initial = batch({ ...inspect, instruction: '' });
  const route = async (review: typeof inspect) => {
    const f = await classifier(initial, batch(review));
    return routeAgentBotBatch([
      f.options('review', inspect.instruction, { sessionTools, assistantReply: '会请项目审查。' }),
      f.options('fix', change.instruction, { sessionTools, assistantReply: '会请项目检查并修复。' }),
    ]);
  };
  expect(await route(inspect)).toMatchObject([
    { targets: [{ afterDelivery: 'deliver' }] }, { targets: [{ afterDelivery: 'closeout_and_archive' }] },
  ]);
  await expect(route({ ...inspect, after_delivery: 'closeout_and_archive' })).rejects.toThrow();
});

it('records explicit scoped abandonment without accepting fabricated instructions or authorizing worktree deletion', () => {
  const instruction = 'Abandon the prototype and finish.';
  const review = { status: 'abandoned', instruction, outcome: 'prototype', summary: 'The user abandoned the prototype.' };
  expect(readGoalCloseoutDecision(JSON.stringify(review), [], instruction)).toEqual({ status: 'abandoned', outcome: 'prototype', summary: review.summary });
  expect(() => readGoalCloseoutDecision(JSON.stringify(review), [], 'Finish.')).toThrow();
  expect(() => readGoalCloseoutDecision(JSON.stringify(review), [], 'Do not ' + instruction)).toThrow();
  expect(() => readGoalCloseoutDecision(JSON.stringify({ ...review, summary: 'Done.' }), [], instruction)).toThrow();
  expect(() => readGoalCloseoutDecision(JSON.stringify({ ...review, discard: true }), [], instruction)).toThrow();
});

it('requires a current direct decision naming the same outcome even when the model quotes the request exactly', () => {
  const review = (instruction: string, direct: string | undefined) => readGoalCloseoutDecision(JSON.stringify({
    status: 'abandoned', instruction, outcome: '原型', summary: '用户已放弃原型。',
  }), [], direct);
  for (const text of ['收尾', '归档', '好', '不要放弃原型并收尾', '放弃原型吗？', '放弃报告并收尾', '“放弃原型并收尾”', '放弃原型但先别收尾']) {
    expect(() => review(text, text)).toThrow(/abandonment/);
  }
  const command = '放弃原型并收尾';
  expect(() => review(command, undefined)).toThrow(/abandonment/);
  expect(() => review(command, '收尾')).toThrow(/abandonment/);
  expect(review(command, command)).toMatchObject({ status: 'abandoned', outcome: '原型' });
});
