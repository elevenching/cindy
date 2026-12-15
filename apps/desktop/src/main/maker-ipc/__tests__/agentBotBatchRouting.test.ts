import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createAgentBotDuplex, type AgentBotDuplexPorts, type AgentBotRoutingInput } from '../agentBotDuplex.js';
import { failAgentBotRouting, retryAgentBotRouting } from '../agentBotLedger.js';
import { AgentBotDecisionProblem } from '../agentBotDecision.js';
import { AgentBotRoutingUnavailable } from '../agentBotRoutingRuntime.js';
import { readParallelBuddyMeta, type ParallelBuddyMeta } from '../../../shared/buddyParallelDm.js';
import { routeAgentBotBatch, routeAgentBotInput, type AgentBotRoutingOptions } from '../agentBotRoutingHistory.js';
import { beginAgentBotCacheDiagnostic, clearAgentBotCacheDiagnostics, observeAgentBotCacheRequest } from '../../maker-host/agent-bot-cache-diagnostics.js';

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
  const samples: unknown[] = [];
  const options = (clientId: string, text: string, extra: Partial<AgentBotRoutingOptions> = {}): AgentBotRoutingOptions => ({
    directory, scope: ['chat'], activities, input: { clientId, text }, signal: new AbortController().signal,
    assertCurrent: async () => {}, compactionObservable: true,
    messages: [], turns: [], sample: value => samples.push(value),
    open: async ({ resume }, host) => ({
      id: 'fixture', resumed: Boolean(resume), close: async () => {},
      async call(_method, params) {
        calls.push((params.parts as { text: string }[])[0]!.text);
        const output = outputs.shift() ?? { ...empty, reply: '你好' };
        host.emit({ type: 'text', data: typeof output === 'string' ? output : JSON.stringify(output) });
        host.emit({ type: 'usage', data: { input: 25_076, cached: 23_552 } });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    }),
    ...extra,
  });
  return { options, calls, samples };
}

it('continues the recommended implementation on the first decision even with an object-shaped message reference', async () => {
  const text = '按你推荐的方案实现并交付收尾';
  const proposal = '正文和底栏分开。'.repeat(225) + 'A（推荐）保留轻量已接收，A（推荐）带简短活动名。你定下这两点，我就直接安排工程会话按此方案实现。';
  const messages = [{ id: 'proposal', position: 351, role: 'assistant' as const, rootIds: ['footer'], text: proposal }];
  const f = await classifier(
    { targets: [{ activityId: 'footer', part: text, context: { messages: [{ id: 'proposal' }] } }] },
    { targets: [{ activityId: 'footer', intent: 'closeout', context: { messages: ['proposal'] } }] },
  );
  const options = f.options('confirm', text, { messages, watermarks: new Map([['footer', 1]]),
    activities: [{ id: 'footer', kind: 'project', goal: '审查活动收尾清理与补充气泡消失原因', pendingInputs: [] }] });
  const result = await routeAgentBotInput(options);
  expect(f.calls).toHaveLength(1);
  expect(JSON.parse(f.calls[0]!).messageUpdates[0].text).toBe(proposal);
  expect(result).toMatchObject({ targets: [{ activityId: 'footer', context: { messages: ['proposal'] } }] });
  expect(result).not.toHaveProperty('targets.0.intent');
  expect(await routeAgentBotInput(options)).toEqual(result);
  expect(f.calls).toHaveLength(1);
});

it('shows settled activities again after their receipt and keeps cited historical restrictions as evidence only', async () => {
  const activity = { id: 'footer', kind: 'project' as const, goal: '气泡底栏演示', status: 'settled' as const, pendingInputs: [] };
  const source = { id: 'request', position: 1, role: 'user' as const, rootIds: ['footer'], text: '全程只在对话内模拟，不关联真实项目。先给方案。' };
  const proposal = { id: 'plan', position: 2, role: 'assistant' as const, rootIds: ['footer'], text: '底栏示例。'.repeat(430) + '推荐保留已接收，显示简短活动名。' };
  const options = { activities: [activity], messages: [source, proposal], watermarks: new Map([['footer', 1]]) };
  const follow = '按你推荐的方案实现并交付收尾';
  const context = { messages: ['request', 'plan'], constraints: ['不关联真实项目'] };
  const f = await classifier({ targets: [] }, { targets: [{ activityId: 'footer', afterDelivery: 'closeout', context }] });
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
  expect(decision).toMatchObject({ targets: [{ activityId: 'footer', afterDelivery: 'closeout', context: { messages: ['plan'] } }] });
  expect(decision).not.toHaveProperty('targets.0.context.constraints');
  expect(await routeAgentBotInput(input)).toEqual(decision);
  expect(f.calls).toHaveLength(2);
  const g = await classifier({ targets: [{ new: { kind: 'question', goal: '独立比较' }, context }] });
  const independent = await routeAgentBotInput(g.options('other', '另开一个活动独立比较这个方案。', options));
  expect(independent).toMatchObject({ targets: [{ new: { goal: '独立比较' }, context: { messages: ['request', 'plan'] } }] });
  expect(independent).not.toHaveProperty('targets.0.context.constraints');
  expect(g.calls).toHaveLength(1);
  const paraphrase = await classifier({ targets: [{ activityId: 'footer', afterDelivery: 'closeout',
    context: { ...context, constraints: ['允许关联真实项目'] } }] });
  const preserved = await routeAgentBotInput(paraphrase.options('whole', follow, options));
  expect(preserved).toMatchObject({ targets: [{ activityId: 'footer', context: { messages: ['plan'] } }] });
  expect(JSON.stringify(preserved)).not.toContain('允许关联真实项目');
  expect(preserved).not.toHaveProperty('targets.0.context.constraints');
  expect(paraphrase.calls).toHaveLength(1);
  for (const target of [
    { activityId: 'footer', intent: 'closeout', mode: 'now', context },
    { activityId: 'footer', context: { ...context, messages: ['plan'] } },
    { activityId: 'footer', part: '交付', context: { ...context, constraints: ['允许关联真实项目'] } },
  ]) {
    const h = await classifier({ targets: [target] }, { targets: [target] });
    await expect(routeAgentBotInput(h.options('unverified', follow, options))).rejects.toThrow();
  }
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

it('binds only the selected source fragments when a discussion needs data from a previously split message', async () => {
  const original = '采购乙需要3天。陆运80元需3天，空运240元需1天。另办一件事。';
  const messages = [{ id: 'input', text: original, position: 1, role: 'user' as const, rootIds: ['buy', 'ship', 'other'] }];
  const target = { new: { kind: 'question', goal: '复核运输' } };
  const f = await classifier({ targets: [{ ...target, context: { messages: ['input'] } }] }, {
    bindings: [{ eventId: 1, target: 1, id: 'input', activityIds: ['buy', 'ship'] }],
    targets: [{ activityId: 'other', intent: 'cancel', mode: 'now' }],
  });
  const options = f.options('discuss', '请复核能否五天送达', { messages });
  const result = await routeAgentBotInput(options);
  expect(result).toMatchObject({ targets: [{ context: { messages: ['input'], messageScopes: [
    { id: 'input', activityIds: ['buy', 'ship'] },
  ] } }] });
  expect(f.calls).toHaveLength(2);
  expect(JSON.parse(f.calls[1]!).repair).toContain('activityIds');
  expect(await routeAgentBotInput(options)).toEqual(result);
  expect(f.calls).toHaveLength(2);
  const forged = await classifier({ targets: [{ ...target, context: { messages: [{ id: 'input', activityIds: ['foreign'] }] } }] });
  await expect(routeAgentBotInput(forged.options('invalid', '复核', { messages }))).rejects.toThrow();
  expect(forged.calls).toHaveLength(1);
});

it('blocks privilege escalation on a malformed evidence repair', async () => {
  const f = await classifier({ targets: [{ activityId: '采购', context: { messages: [{ id: 'missing', intent: 'cancel' }] } }] },
    { targets: [{ activityId: '采购', intent: 'closeout' }] });
  await expect(routeAgentBotInput(f.options('current', '继续检查'))).rejects.toThrow();
});

function queue() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const duplex = createAgentBotDuplex();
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

it('admits during a blocked turn then jointly classifies four receipts and two corrections before delivering either goal', async () => {
  const h = queue();
  const f = await classifier({ decisions: [
    ...['r1', 'r2', 'r3', 'r4'].map(eventId => ({ eventId, targets: [] })),
    { eventId: 'u1', targets: [{ activityId: '采购' }, { activityId: '运输', supersededBy: 'u2' }] },
    { eventId: 'u2', targets: [{ activityId: '运输' }], reply: '运输按周四安排' },
  ] });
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

it('keeps a local reply out of execution and ignores receipt and system attempts to speak or acquire user authority', async () => {
  const f = await classifier({ decisions: [
    { eventId: 'u', targets: [], reply: '四' },
    { eventId: 'r', targets: [{ activityId: '运输', intent: 'cancel' }], reply: '停止' },
    { eventId: 's', targets: [{ new: { kind: 'project', goal: 'unauthorized' } }] },
  ] });
  const requests = [
    f.options('u', '二加二等于几？'),
    f.options('r', '撤销运输', { receipt: { rootId: '采购', depth: 1, messageId: 'pub' } }),
    f.options('s', '', { input: { clientId: 's', text: '', systemEvent: { activityId: '运输', action: 'restore' } } }),
  ];
  expect(await routeAgentBotBatch(requests)).toEqual([{ ...empty, reply: '四' }, empty, empty]);
  expect(await routeAgentBotBatch(requests)).toEqual([{ ...empty, reply: '四' }, empty, empty]);
  expect(f.calls).toHaveLength(1);
});

it('keeps a new goal addressable by a later event without sharing attachment or message authority', async () => {
  const f = await classifier({ decisions: [
    { eventId: 'new1', targets: [{ new: { kind: 'question', goal: '标语' }, context: { messages: ['later'] } }] },
    { eventId: 'u2', targets: [{ activityId: 'new1', context: { messages: ['new1', 'later'] } }] },
  ] }, { decisions: [
    { eventId: 'new1', targets: [{ new: { kind: 'question', goal: '标语' } }] },
    { eventId: 'u2', targets: [{ activityId: 'new1', context: { messages: ['later'] } }] },
  ] });
  const requests = [
    f.options('new1', '写标语'),
    f.options('u2', '不要提日期', { messages: [
      { id: 'new1', rootIds: [], text: '写标语', role: 'user', position: 1 },
      { id: 'later', rootIds: [], text: '新增资料', role: 'assistant', position: 2 },
    ] }),
  ];
  await expect(routeAgentBotBatch(requests)).rejects.toThrow(/evidence/);
  expect(f.calls).toHaveLength(1);
  const decisions = await routeAgentBotBatch(requests);
  expect(decisions).toMatchObject([{ targets: [{ new: { goal: '标语' } }] },
    { targets: [{ activityId: 'new1', context: { messages: ['later'] } }] }]);
  expect(f.calls[0]!.split('写标语')).toHaveLength(2);
});

it.each([
  [{ eventId: 'u1', targets: [] }],
  [{ eventId: 'u1', targets: [] }, { eventId: 'u1', targets: [] }],
  [{ eventId: 'u2', targets: [] }, { eventId: 'u1', targets: [] }],
  [{ eventId: 'u1', targets: [{ activityId: '采购', supersededBy: 'u2' }] }, { eventId: 'u2', targets: [{ activityId: '运输' }] }],
  [{ eventId: 'u1', targets: [] }, { eventId: 'u2', targets: [{ activityId: '运输', attachmentIds: ['input:1'] }] }],
].map(decisions => ({ decisions })))('repairs malformed event output in place without replacing a named activity %#', async bad => {
  const good = { decisions: [{ eventId: 'u1', targets: [], reply: '好的' }, { eventId: 'u2', targets: [], reply: '你好' }] };
  const f = await classifier(bad, good);
  const result = routeAgentBotBatch([f.options('u1', '收到', {
    attachments: [{ id: 'input:1', name: 'one', available: true, type: 'image' }],
  }), f.options('u2', '你好')]);
  if (bad.decisions.some(item => item.targets.length)) await expect(result).rejects.toThrow(/repair/);
  else await expect(result).resolves.toEqual([{ ...empty, reply: '好的' }, { ...empty, reply: '你好' }]);
  expect(f.samples).toMatchObject([{ generation: 0, resumed: false }, { generation: 0, resumed: true }]);
  expect(Object.keys(JSON.parse(f.calls[1]!))).toEqual(['repair']);
});

it('delivers disjoint original clauses for one activity together, retaining only that activity’s selected context', async () => {
  const text = '运输先保持最低成本。另开总工期核对。若超期，让运输复核。只在这里演示。';
  const a = { activityId: '运输', part: '运输先保持最低成本。', context: { constraints: ['只在这里演示。'] } };
  const b = { new: { kind: 'question', goal: '工期' }, part: '另开总工期核对。' };
  const c = { activityId: '运输', part: '若超期，让运输复核。', context: { messages: ['source'], constraints: ['只在这里演示。'] } };
  const messages = [{ id: 'source', text: '最多五天', position: 1, role: 'assistant' as const, rootIds: [] }];
  const f = await classifier({ targets: [a, b, c] });
  const input = f.options('u', text, { messages });
  const result = await routeAgentBotInput(input);
  expect(result).toMatchObject({ targets: [
    { activityId: '运输', part: a.part + '\n' + c.part, context: { messages: ['source'], constraints: [{ inputId: 'u' }] } },
    { new: { goal: '工期' }, part: b.part },
  ] });
  expect(await routeAgentBotInput(input)).toEqual(result);
  expect(f.calls).toHaveLength(1);
  for (const targets of [[c, b, a], [a, b, { ...c, part: '最低成本。' }], [a, b, { ...c, part: '改变运输方式' }],
    [a, b, { ...c, intent: 'closeout', mode: 'now' }], [a, b, { ...c, afterDelivery: 'closeout' }],
    [a, b, { ...c, attachmentIds: ['input:1'] }]]) {
    const g = await classifier({ targets }, { targets });
    await expect(routeAgentBotInput(g.options('u', text, { messages }))).rejects.toThrow();
  }
});

it('finishes a missing batch wrapper locally only after every ordinary event object is complete', async () => {
  const response = { decisions: [
    { eventId: 1, targets: [
      { activityId: '采购', part: '采购和运输周五交' },
      { activityId: '运输', part: '采购和运输周五交', supersededBy: 2 },
      { new: { kind: 'question', goal: '标语' }, part: '另写标语' },
    ] },
    { eventId: 2, targets: [{ activityId: '运输', part: '运输改到周四' }, { activityId: '@1.3', part: '标语不提日期' }] },
  ] };
  const f = await classifier(JSON.stringify(response).slice(0, -2));
  const results = await routeAgentBotBatch([f.options('a', '采购和运输周五交，另写标语'), f.options('b', '运输改到周四，标语不提日期')]);
  expect(results[0]).toMatchObject({ targets: [{ activityId: '采购' }, { new: { goal: '标语' } }] });
  expect(results[1]).toMatchObject({ targets: [{ activityId: '运输', context: { replaces: [{ inputId: 'a' }] } }, { activityId: 'a' }] });
  expect(f.calls).toHaveLength(1);
  const unsafe = JSON.stringify({ decisions: [
    { eventId: 1, targets: [{ activityId: '采购', intent: 'cancel', mode: 'now' }] },
    { eventId: 2, targets: [], reply: '好的' },
  ] }).slice(0, -2);
  const g = await classifier(unsafe, unsafe);
  await expect(routeAgentBotBatch([g.options('a', '停止采购'), g.options('b', '收到')])).rejects.toThrow();
});

it.each([undefined, '采购核价，运输改期'])('never mixes full wording with a narrower assignment to an existing goal %#', async part => {
  const bad = { targets: [{ activityId: '采购', part: '采购核价' }, { activityId: '运输', part }] };
  const f = await classifier(bad, bad);
  await expect(routeAgentBotInput(f.options('u', '采购核价，运输改期'))).rejects.toThrow(/verbatim/);
});

it('resets evidence indexes after compaction, patches only changed fields and avoids immediate rotation after a large anchor', async () => {
  const f = await classifier();
  const messages = Array.from({ length: 40 }, (_, i) => ({
    id: 'm' + i, text: '甲'.repeat(720), position: i + 1, role: 'assistant' as const, rootIds: ['采购'],
  }));
  const turns = [{ rootId: '采购', inputId: 'a', ownerText: '旧任务' }];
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
  expect(payloads[3].messageUpdates).toHaveLength(40);
  expect(payloads[3].turnUpdates).toHaveLength(1);
  expect(payloads[4].messageUpdates).toEqual([]);
});

it('sends repeated receipt text only once while keeping the evidence ID', async () => {
  const f = await classifier();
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
  const f = await classifier({ decisions: [
    { eventId: 1, targets: [{ activityId: '运输', supersededBy: 2 }] },
    { eventId: 2, targets: [{ activityId: '运输' }] },
  ] });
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
  const f = await classifier({ collaborationMode, sharedRequest: true,
    targets: ['成本', '时效'].map(goal => ({ new: { kind: 'question', goal }, speakerLabel: goal,
      collaborationRole: goal === '成本' && collaborationMode === 'compete_and_review' ? 'reviewer' : 'participant' })) });
  const result = await routeAgentBotInput(f.options('u', text));
  expect(result).toMatchObject({ targets: [
    { collaborationMode, speakerLabel: '成本', part: text },
    { collaborationMode, speakerLabel: '时效', part: text },
  ] });
});

it('addresses the second newly split result and replays its durable ID after a restart', async () => {
  const h = queue();
  const f = await classifier({ decisions: [
    { eventId: 1, targets: [
      { new: { kind: 'question', goal: '货物' }, part: '货物报价' },
      { new: { kind: 'question', goal: '快递' }, part: '快递报价' },
    ] },
    { eventId: 2, targets: [{ activityId: '@1.2' }] },
  ] });
  h.ports.decideBatch = async requests => routeAgentBotBatch(requests.map(([input]) =>
    f.options(input.clientId, input.text)));
  await h.start();
  await h.submit('first', { text: '货物报价，快递报价' });
  await h.submit('revision', { text: '快递优先时效' });
  h.release.resolve();
  await vi.waitFor(() => expect(h.trace).toContain('settle revision'));
  const second = h.trace.find(item => item.startsWith('bind first activity-'))!.split(' ')[2]!;
  expect(h.trace).toContain('bind revision ' + second);
  expect(h.trace.filter(item => item.startsWith('run '))).toHaveLength(2);
  expect(await routeAgentBotInput(f.options('revision', '快递优先时效', {
    activities: [{ id: second, kind: 'question', goal: '快递', pendingInputs: [] }],
  }))).toMatchObject({ targets: [{ activityId: second }] });
  expect(f.calls).toHaveLength(1);
});

it('rejects a forward reference before the first binding even alongside a valid existing goal', async () => {
  const bad = { decisions: [
    { eventId: 1, targets: [{ activityId: '采购' }, { activityId: '@2.1' }] },
    { eventId: 2, targets: [{ new: { kind: 'question', goal: '快递' } }] },
  ] };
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
  const f = await classifier({ decisions: [
    { eventId: 1, targets: [
      { activityId: '采购', part: '采购和运输周五交' },
      { activityId: '运输', part: '采购和运输周五交', supersededBy: 2 },
      { new: { kind: 'question', goal: '标语' }, part: '写一句标语' },
    ] },
    { eventId: 2, targets: [{ activityId: '运输', part: '运输周四' }, { activityId: '@1.3', part: '标语不提日期' }] },
  ] });
  const requests = [f.options('mixed', '采购和运输周五交，写一句标语'), f.options('change', '运输周四，标语不提日期')];
  const decisions = await routeAgentBotBatch(requests);
  expect(decisions).toMatchObject([
    { targets: [{ activityId: '采购' }, { new: { goal: '标语' } }] },
    { targets: [{ activityId: '运输' }, { activityId: 'mixed' }] },
  ]);
  expect(await routeAgentBotBatch(requests)).toEqual(decisions);
  expect(f.calls).toHaveLength(1);
});

it('shares the original discussion question when all independent perspectives omit identical text', async () => {
  const text = '两个独立会话分别评估这笔差额，最后汇总。';
  const f = await classifier({ collaborationMode: 'round_robin', sharedRequest: true,
    targets: ['成本', '时效'].map(goal => ({ new: { kind: 'question', goal }, speakerLabel: goal,
      collaborationRole: goal === '时效' ? 'moderator' : 'participant' })) });
  const result = await routeAgentBotInput(f.options('u', text));
  expect(result).toMatchObject({ targets: [
    { part: text, speakerLabel: '成本', collaborationMode: 'round_robin' },
    { part: text, speakerLabel: '时效', collaborationMode: 'round_robin' },
  ] });
  expect(f.calls).toHaveLength(1);
});

it('preserves explicit discussion roles and models returned inside each new participant without replanning', async () => {
  const text = '两个不同模型从成本和时效视角分别评估多花160元是否必要，首轮独立判断，最后汇总。';
  const targets = ['成本', '时效'].map((goal, i) => ({
    new: { kind: 'question', goal, speakerLabel: goal, collaborationRole: i ? 'moderator' : 'participant', requestedModel: 'model-' + i },
    context: { messages: [{ id: 'original', activityIds: ['采购', '运输'] }] },
  }));
  const proposal = { collaborationMode: 'round_robin', sharedRequest: true, targets };
  const messages = [{ id: 'original', text: '甲乙采购、陆运空运', position: 1, role: 'user' as const, rootIds: ['采购', '运输'] }];
  const f = await classifier(proposal);
  const result = await routeAgentBotInput(f.options('u', text, { messages }));
  expect(result).toMatchObject({ targets: targets.map(({ new: { goal, collaborationRole, requestedModel } }) => ({
    part: text, speakerLabel: goal, collaborationRole, requestedModel, collaborationMode: 'round_robin',
    context: { messages: ['original'], messageScopes: [{ id: 'original', activityIds: ['采购', '运输'] }] },
  })) });
  expect(f.calls).toHaveLength(1);
  for (const bad of [{ ...targets[0], requestedModel: 'other' }, { new: { ...targets[0]!.new, intent: 'closeout' } }]) {
    const g = await classifier({ ...proposal, targets: [bad, targets[1]] }, proposal);
    await expect(routeAgentBotInput(g.options('u', text, { messages }))).rejects.toThrow();
    expect(g.calls).toHaveLength(1);
  }
});

it.each(['ordinary', 'attachment', 'mixed', 'duplicate', 'project'])('does not infer a shared question for %s targets', async kind => {
  const bad = { collaborationMode: 'round_robin',
    targets: ['成本', '时效'].map((goal, i) => ({ new: { kind: kind === 'project' ? 'project' : 'question', goal },
      speakerLabel: kind === 'duplicate' ? '成本' : goal, part: kind === 'mixed' && i === 0 ? '成本' : undefined })) };
  const f = await classifier(bad, bad);
  const text = kind === 'ordinary' ? '成本核价，时效改期' : '两个独立会话分别评估成本和时效，最后汇总。';
  await expect(routeAgentBotInput(f.options('u', text, kind === 'attachment' ? {
    attachments: [{ id: 'input:1', name: 'One', available: true, type: 'image' }],
  } : {}))).rejects.toThrow(/valid part/);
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

it('keeps the meaning of a replaced clause without sharing unrelated text or model-supplied pointers on replay', async () => {
  const text = '标语用中文，采购和运输周五交，再单独报价';
  const f = await classifier({ decisions: [
    { eventId: 1, targets: [{ activityId: '运输', part: '采购和运输周五交', supersededBy: 2 }] },
    { eventId: 2, targets: [
      { activityId: '运输', part: '运输改到周四', context: { replaces: [{ inputId: 'forged', start: 0, end: 6 }] } },
      { activityId: '采购', part: '采购仍然周五' },
    ] },
  ] });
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
  const valid = { targets: [{ new: { kind: 'question', goal: '工期核对' }, part: '核对串行工期最多五天' },
    { activityId: '运输', part: '若超期让运输复核', context: { constraints: ['串行工期最多五天'] } }] };
  const invalid = { targets: [{ activityId: '运输', context: { constraints: ['改成十天'] } }] };
  const widened = await classifier(invalid, valid);
  await expect(routeAgentBotInput(widened.options('widened', text))).rejects.toThrow(/change destinations/);
  const f = await classifier({ targets: [valid.targets[0], invalid.targets[0]] }, valid);
  const route = await routeAgentBotInput(f.options('u', text));
  expect(route).toMatchObject({ targets: [{ new: { goal: '工期核对' } },
    { activityId: '运输', context: { constraints: [{ inputId: 'u', start: 2, end: text.indexOf('，') }] } }] });
  expect(f.calls).toHaveLength(2);
});

it('rotates a stalled runtime before sending and closes its late opening without a second model call', async () => {
  const f = await classifier({ ...empty, reply: '收到' });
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
  const f = await classifier({ targets: [], reply: '你好，有什么需要处理的？' }, { targets: [], statusActivityIds: ['采购'] });
  expect(await routeAgentBotInput(f.options('u', '你好'))).toMatchObject({ reply: '你好，有什么需要处理的？' });
  expect(await routeAgentBotInput(f.options('v', '采购进展如何'))).toMatchObject({ statusActivityIds: ['采购'] });
  expect(f.calls).toHaveLength(2);
});

it('accepts separate assignments with all selected restrictions when the title belongs to neither activity', async () => {
  const input = '【青梨对照试验】不联网。分别跟进两件事。采购核价。运输排期。';
  const targets = ['采购核价。', '运输排期。'].map(part => ({
    new: { kind: 'question', goal: part }, part, context: { constraints: ['不联网。'] },
  }));
  const f = await classifier({ targets });
  const decision = await routeAgentBotInput(f.options('paired', input));
  expect(decision).toMatchObject({ targets: targets.map(({ part }) => ({
    part, context: { constraints: [{ inputId: 'paired', start: input.indexOf('不'), end: input.indexOf('分') }] },
  })) });
  expect(f.calls).toHaveLength(1);
});

it('rejects a control that drops an unassigned condition without reclassifying the request', async () => {
  const f = await classifier({ targets: [{ activityId: '采购', intent: 'closeout', mode: 'now', part: '采购收尾' },
    { activityId: '运输', part: '检查运输' }] });
  await expect(routeAgentBotInput(f.options('combined', '等我确认再让采购收尾，检查运输'))).rejects.toThrow(/conditions/);
  expect(f.calls).toHaveLength(1);
});

it('resolves batch references with the real goal and correction when checking an assignment', async () => {
  const f = await classifier({ decisions: [
    { eventId: 1, targets: [{ activityId: '运输', part: '运输周五交', supersededBy: 2 },
      { new: { kind: 'question', goal: '写标语' }, part: '写标语', context: { constraints: ['不要日期'] } }] },
    { eventId: 2, targets: [{ activityId: '运输', part: '运输改周四' }, { activityId: '@1.2', part: '标语保留' }] },
  ] });
  const [first, second] = await routeAgentBotBatch([
    f.options('one', '运输周五交，写标语，不要日期'), f.options('two', '运输改周四，标语保留'),
  ]);
  expect(first).toMatchObject({ targets: [{ new: { goal: '写标语' } }] });
  expect(second).toMatchObject({ targets: [{ activityId: '运输' }, { activityId: 'one' }] });
  expect(f.calls).toHaveLength(1);
});

it('keeps shared restrictions with a same-batch correction and removes only references already supplied to that target', async () => {
  const text = '采购和运输周五交。另写标语。不设提醒。';
  const f = await classifier({ decisions: [
    { eventId: 1, targets: [
      { activityId: '采购', part: '采购和运输周五交。', context: { constraints: ['不设提醒。'] } },
      { activityId: '运输', part: '采购和运输周五交。', context: { constraints: ['不设提醒。'] }, supersededBy: 2 },
      { new: { kind: 'question', goal: '写标语' }, part: '另写标语。' },
    ] },
    { eventId: 2, targets: [
      { activityId: '运输', part: '运输改周四', context: { messages: ['first'], constraints: ['不设提醒。'] } },
      { activityId: '@1.3', part: '标语不写日期', context: { messages: ['first'] } },
    ] },
  ] });
  const requests = [f.options('first', text), f.options('follow', '运输改周四，标语不写日期')];
  const [first, second] = await routeAgentBotBatch(requests);
  expect(first).toMatchObject({ targets: [{ activityId: '采购' }, { new: { goal: '写标语' } }] });
  expect(second).toMatchObject({ targets: [{ activityId: '运输', context: {
    replaces: [{ inputId: 'first', start: 0, end: '采购和运输周五交。'.length }],
    constraints: [{ inputId: 'first', start: text.indexOf('不设'), end: text.length }] } }, { activityId: 'first' }] });
  expect(JSON.stringify(second)).not.toContain('"messages"');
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
  const f = await classifier({ targets: [{ activityId: '采购', part: '错误的切片' }] },
    { targets: [{ activityId: '采购', intent: 'closeout', mode: 'now' }] });
  await expect(routeAgentBotInput(f.options('u', '继续实现'))).rejects.toThrow(/repair/);
  expect(f.calls).toHaveLength(2);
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
    await vi.advanceTimersByTimeAsync(1600);
    expect(h.batches).toEqual([['slow', 'user']]);
    expect(h.trace.filter(item => item.startsWith('skip'))).toEqual(['skip slow', 'skip user']);
    expect(h.trace.some(item => item.startsWith('settle'))).toBe(false);
    expect(h.ports.warn).not.toHaveBeenCalled();
  } finally {
    h.duplex.abortAll();
    vi.useRealTimers();
  }
});

it('rejects constraints borrowed from an unrelated activity even when event IDs are in the same batch', async () => {
  const bad = { decisions: [
    { eventId: 1, targets: [{ activityId: '采购', context: { constraints: ['不改价格'] } }] },
    { eventId: 2, targets: [{ activityId: '运输', context: { constraints: ['不改价格'] } }] },
  ] };
  const f = await classifier(bad, bad);
  await expect(routeAgentBotBatch([f.options('one', '采购不改价格'), f.options('two', '运输提前')])).rejects.toThrow(/constraint/);
});

it('answers social messages and scalar questions without another decision', async () => {
  const f = await classifier({ targets: [], reply: '不客气' }, { targets: [], reply: 9.25 }, { targets: [], reply: '-2' });
  expect(await routeAgentBotInput(f.options('a', '谢谢'))).toEqual({ ...empty, reply: '不客气' });
  expect(await routeAgentBotInput(f.options('b', '总值'))).toMatchObject({ reply: '9.25' });
  expect(await routeAgentBotInput(f.options('c', '结果呢'))).toMatchObject({ reply: '-2' });
  expect(f.calls).toHaveLength(3);
});

it('repairs an empty owner decision after a silent receipt and continues the waiting activity exactly once', async () => {
  const h = queue();
  const message = { id: 'plan', position: 1, role: 'assistant' as const, rootIds: ['运输'], text: '装车后告诉我，我再核对送达时间。' };
  const f = await classifier({ targets: [] }, { targets: [], noAction: true },
    { targets: [{ activityId: '运输', context: { messages: [message.id] } }] });
  const options = f.options('update', '装好了', { messages: [message] });
  await routeAgentBotInput(f.options('receipt', message.text, {
    messages: [message], receipt: { rootId: '运输', messageId: message.id, depth: 1 },
  }));
  h.ports.decide = () => routeAgentBotInput(options);
  await h.submit('update', { text: options.input.text });
  await vi.waitFor(() => expect(h.trace).toContain('settle update'));
  expect(h.trace).toEqual(['receive update', 'bind update 运输', 'run 运输', 'settle update']);
  expect(await routeAgentBotInput(options)).toMatchObject({ targets: [{ activityId: '运输', context: { messages: ['plan'] } }] });
  expect(f.calls).toHaveLength(3);
  expect(Object.keys(JSON.parse(f.calls[2]!))).toEqual(['repair']);
});

it('delivers a whole follow-up once when its own ID is repeated as evidence', async () => {
  const h = queue();
  const f = await classifier({ targets: [{ activityId: '运输', context: {
    messages: ['update', 'plan', { id: 'update' }], inputs: ['update'],
  } }] });
  const options = f.options('update', '装车完成', { messages: [
    { id: 'plan', position: 1, role: 'assistant', rootIds: ['运输'], text: '装车后告诉我，我再核对时间。' },
  ] });
  h.ports.decide = () => routeAgentBotInput(options);
  await h.submit('update', { text: options.input.text });
  await vi.waitFor(() => expect(h.trace).toContain('settle update'));
  expect(h.trace).toEqual(['receive update', 'bind update 运输', 'run 运输', 'settle update']);
  expect(await routeAgentBotInput(options)).toMatchObject({ targets: [
    { activityId: '运输', context: { messages: ['plan'], inputs: [] } },
  ] });
  expect(f.calls).toHaveLength(1);
});

it.each([
  { context: { messages: ['update', 'unknown'] } },
  { context: { messages: [{ id: 'update', activityIds: ['采购'] }] } },
  { context: { messages: [{ id: 'update', intent: 'cancel' }] } },
  { part: '装车完成', context: { messages: ['update'] } },
  { intent: 'closeout', mode: 'now', context: { messages: ['update'] } },
  { afterDelivery: 'closeout', context: { messages: ['update'] } },
])('does not excuse invalid, scoped or privileged evidence as a repeated input %#', async target => {
  const f = await classifier({ targets: [{ activityId: '运输', ...target }] });
  await expect(routeAgentBotInput(f.options('update', '装车完成，先别发车'))).rejects.toMatchObject({ reason: 'evidence' });
  expect(f.calls).toHaveLength(1);
});

it('keeps an invalid decision retryable across restart and dispatches the original input once', async () => {
  const h = queue();
  const invalid = 'not-json with private content';
  const f = await classifier(invalid, invalid, { targets: [{ activityId: '运输' }] });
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
    reason: 'format', stage: 'repair', outputShape: 'other', outputChars: invalid.length,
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
  expect(h.trace).toEqual(['receive update', 'bind update 运输', 'run 运输', 'settle update']);
  expect(f.calls).toHaveLength(3);
});

it.each([
  [new AgentBotDecisionProblem('target', 'Missing activity'), 'target'],
  [new AgentBotDecisionProblem('scope', 'Missing authorization'), 'scope'],
  [new AgentBotRoutingUnavailable('Model did not finish'), 'routerModel'],
])('persists the correct main-chat failure category for %s', async (error, issue) => {
  const h = queue();
  h.ports.decide = async () => { throw error; };
  h.ports.failRouting = vi.fn(async () => true);
  await h.submit('update');
  await vi.waitFor(() => expect(h.ports.failRouting).toHaveBeenCalledWith({ clientId: 'update', text: 'update' }, issue));
  expect(h.trace).toEqual(['receive update']);
});

it('keeps background observations silent when a user result in the same batch needs repair', async () => {
  const batch = (user: object) => ({ decisions: [
    { eventId: 1, targets: [] },
    { eventId: 2, targets: [], ...user },
  ] });
  const f = await classifier(batch({ noAction: true }), batch({ reply: '不客气。' }));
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
  const f = await classifier({ targets: [], statusActivityIds: ['采购'] });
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
  const decision = { targets: [{ activityId: '采购', context: { messages: [{ id: 'old', activityIds: ['b'] }] } }] };
  const f = await classifier(decision, decision);
  const messages = [old, ...recent];
  const request = f.options('now', '继续', { messages, quotedMessage: old });
  expect(await routeAgentBotInput(request)).toMatchObject({ targets: [{ context: { messageScopes: [{ id: 'old', activityIds: ['b'] }] } }] });
  const payload = JSON.parse(f.calls[0]!);
  expect(payload.ownerMessage.quotedReference).toMatchObject({ parts, rootIds: old.rootIds });
  expect(payload.messageUpdates[0]).not.toHaveProperty('replyToClientId');
  const file = (await readdir(request.directory))[0]!;
  const saved = JSON.parse(await readFile(path.join(request.directory, file), 'utf8'));
  expect(saved.windowFrom).toBe(2);
  expect(saved.offeredMessages).not.toHaveProperty('old');
  expect(f.samples[0]).toMatchObject({ windowCount: 100, floor: 2, anchorChars: f.calls[0]!.length });
  await expect(routeAgentBotInput(f.options('next', '继续', { messages }))).rejects.toThrow(/unavailable/);
  expect(f.calls).toHaveLength(2);
});

it.each([[1150, 80], [1300, 70]])('shrinks a large anchor with %i tokens per message to %i rows', async (length, count) => {
  const f = await classifier();
  const messages = Array.from({ length: 100 }, (_, i) => ({
    id: 'm' + i, role: 'assistant' as const, position: i + 1, rootIds: [], text: ' a'.repeat(length),
  }));
  await routeAgentBotInput(f.options('now', '继续', { messages }));
  expect(f.samples).toMatchObject([{ windowCount: count, floor: 101 - count }]);
  expect(JSON.parse(f.calls[0]!).messageUpdates).toEqual(messages.slice(-count));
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
  expect(f.samples[1]).toMatchObject({ resumed: true, floor: 2, anchorChars: 0 });
  await routeAgentBotInput(f.options('third', '继续', { messages: messages.filter(message => message.id !== 'm70'), legacyVisibleIds }));
  expect(f.samples[2]).toMatchObject({ resumed: false, generation: 1 });
  expect(legacyVisibleIds).toHaveBeenCalledOnce();
});

it('never submits an oversized event even with no history to drop', async () => {
  const f = await classifier();
  await expect(routeAgentBotInput(f.options('now', ' a'.repeat(100_001)))).rejects.toThrow(/100k/);
  expect(f.calls).toHaveLength(0);
});


it('classifies a pinned lifecycle command with the locked target and original wording', async () => {
  const f = await classifier({
    targets: [{ activityId: '采购', intent: 'closeout', mode: 'now', afterDelivery: 'archive_only' }],
  });
  const result = await routeAgentBotInput(f.options('pinned', '把这个活动收尾、归档', {
    input: { clientId: 'pinned', text: '把这个活动收尾、归档', activityRootId: '采购' },
  }));
  expect(f.calls).toHaveLength(1);
  expect(JSON.parse(f.calls[0]!).ownerMessage).toMatchObject({
    lockedActivityId: '采购', text: '把这个活动收尾、归档',
  });
  expect(result).toMatchObject({ targets: [{ activityId: '采购', intent: 'closeout', mode: 'now' }] });
  expect(result).not.toHaveProperty('targets.0.afterDelivery');
});

it('repairs an invalid lifecycle field combination instead of dropping the command', async () => {
  const f = await classifier(
    { targets: [{ activityId: '采购', intent: 'closeout' }] },
    { targets: [{ activityId: '采购', intent: 'closeout', mode: 'now' }] },
  );
  const result = await routeAgentBotInput(f.options('retry', '把这个活动收尾、归档'));
  expect(f.calls).toHaveLength(2);
  expect(JSON.parse(f.calls[1]!)).toMatchObject({ repair: expect.stringContaining('Fix the JSON') });
  expect(JSON.parse(f.calls[1]!).events ?? JSON.parse(f.calls[1]!)).toBeDefined();
  expect(result).toMatchObject({ targets: [{ activityId: '采购', intent: 'closeout', mode: 'now' }] });
});
