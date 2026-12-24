import { describe, expect, it, vi } from 'vitest';
import { readAgentBotDiscussionPost, runAgentBotDiscussion, type AgentBotDiscussionPost } from '../agentBotCollaboration.js';
import {
  agentBotMergedReplyInstruction, createAgentBotDuplex, runAgentBotModel,
  type AgentBotDuplexPorts, type AgentBotDuplexRun, type Route,
} from '../agentBotDuplex.js';
import { AgentBotRouterModelUnavailable } from '../agentBotRoutingRuntime.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function harness(decisions: Map<string, Route>) {
  const duplex = createAgentBotDuplex();
  const timeline: string[] = [];
  const bound = new Map<string, string>();
  const routeLog: string[] = [];
  const recorded = new Set<string>();
  const runs = new Map<string, ReturnType<typeof deferred<string>>>();
  const observed = new Map<string, ReturnType<typeof deferred<AgentBotDuplexRun>>>();
  const publications = new Map<string, ReturnType<typeof deferred<string>>>();
  const final = new Map<string, ReturnType<typeof deferred<string>>>();
  let barrier: Promise<void> | undefined;
  const port: AgentBotDuplexPorts = {
    sessionId: 'canonical-private-chat',
    receive: async input => {
      if (recorded.has(input.clientId)) return 'duplicate';
      recorded.add(input.clientId);
      timeline.push('user:' + input.clientId);
      return 'accepted';
    },
    waitUntilReady: async signal => {
      await barrier;
      signal.throwIfAborted();
    },
    async decide(input) {
      routeLog.push(input.clientId);
      const decision = decisions.get(input.clientId);
      if (!decision) throw new Error('No published decision.');
      return decision;
    },
    authorize: async (_input, actions) => actions.map(({ id, action }) => ({
      id, action, retain: false, scope: 'each',
    })),
    current: async () => true,
    async bind(input, id) {
      bound.set(input.clientId, id);
    },
    async run(batch) {
      const key = batch.inputs.map(input => input.clientId).join('+');
      observed.get(key)?.resolve(batch);
      return runs.get(key)?.promise ?? key;
    },
    async publish(root, inputs, text) {
      const ids = inputs.map(input => input.clientId).join('+');
      timeline.push(`assistant:${root}:${ids}:${text}`);
      publications.get(ids)?.resolve(text);
      return { published: true, delegated: false, delivered: true };
    },
    async settle(input, _root, status) {
      final.get(input.clientId)?.resolve(status);
    },
    warn: vi.fn(),
  };
  return {
    duplex, timeline, port, bound, routeLog,
    barrier(time: Promise<void>) { barrier = time; },
    send(id: string) { return duplex.submit({ clientId: id, text: 'input ' + id }, port); },
    stage(key: string) {
      const started = deferred<AgentBotDuplexRun>();
      const result = deferred<string>();
      observed.set(key, started);
      runs.set(key, result);
      return { started: started.promise, finish: result.resolve };
    },
    expectPublication(ids: string) {
      const result = deferred<string>();
      publications.set(ids, result);
      return result.promise;
    },
    expectSettlement(id: string) {
      const result = deferred<string>();
      final.set(id, result);
      return result.promise;
    },
  };
}

const question = { kind: 'question', goal: 'Explain a term' } as const;
const project = { kind: 'project', goal: 'Investigate in the workspace' } as const;
const append = (activityId: string, moveInputIds: string[] = []): Route => ({ kind: 'append', activityId, moveInputIds });

describe('Agent Bot private timeline', () => {
  it('answers the original status input once without replacing the activity conclusion', async () => {
    const h = harness(new Map([['initial', project], ['status', append('initial')], ['next', append('initial')]]));
    const run = h.port.run;
    h.port.run = vi.fn(async (batch, signal) => batch.inputs[0]?.clientId === 'status'
      ? { statusText: 'Recorded status: verification pending' } : run(batch, signal));
    const publish = h.port.publish;
    h.port.publish = vi.fn(async (root, inputs, text, statusOnly) => {
      const receipt = await publish(root, inputs, text);
      return statusOnly ? { ...receipt, delivered: false } : receipt;
    });
    const initial = h.stage('initial');
    const initialDone = h.expectSettlement('initial');
    await h.send('initial');
    await initial.started;
    initial.finish('Previously verified result');
    await initialDone;
    const statusInput = { clientId: 'status', text: '查一下，情况如何了？' };
    const statusDone = h.expectSettlement('status');
    await h.duplex.submit(statusInput, h.port);
    await expect(statusDone).resolves.toBe('completed');
    await h.duplex.submit(statusInput, h.port);
    expect(h.port.publish).toHaveBeenCalledTimes(2);
    expect(h.port.publish).toHaveBeenLastCalledWith('initial', [statusInput], 'Recorded status: verification pending', true);
    const next = h.stage('next');
    const nextDone = h.expectSettlement('next');
    await h.send('next');
    expect(await next.started).toMatchObject({ rootId: 'initial', conclusion: 'Previously verified result' });
    next.finish('Next verified result');
    await nextDone;
  });

  it('attaches an immediate route reply to every selected activity', async () => {
    const h = harness(new Map<string, Route>([['request', {
      targets: [{ new: { kind: 'question', goal: '查平台' } }],
      moveInputIds: [],
      reply: '我先帮你核对平台。',
    }]]));
    const notice = vi.fn(async (..._args: Parameters<NonNullable<AgentBotDuplexPorts['notice']>>) => {});
    h.port.notice = notice;
    await h.send('request');
    await vi.waitFor(() => expect(notice).toHaveBeenCalledOnce());
    expect(notice.mock.calls[0]?.[2]).toEqual({
      rootId: 'request',
      inputIds: ['request'],
    });
  });

  it('syncs goalUpdate titles to the host activity before running the updated goal', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'A', goal: '旧标题' }];
    h.port.resolveTarget = async () => ({ goal: '旧标题' });
    const syncGoalTitle = vi.fn(async () => {});
    h.port.syncGoalTitle = syncGoalTitle;
    h.port.decide = async () => ({
      targets: [{ activityId: 'A', directSession: { sessionId: 'S' }, goalUpdate: { title: '新标题', description: '新范围' } }],
      moveInputIds: [], reply: '已更新。',
    });
    const run = h.stage('change');
    const done = h.expectSettlement('change');
    await h.duplex.submit({ clientId: 'change', text: '调整这个目标' }, h.port);
    expect(await run.started).toMatchObject({ rootId: 'A', goal: '新标题' });
    expect(syncGoalTitle).toHaveBeenCalledWith('A', { title: '新标题', description: '新范围' });
    run.finish('完成');
    await expect(done).resolves.toBe('completed');
    h.duplex.abortAll();
  });

  it('associates a status-only notice with the referenced activities', async () => {    const h = harness(new Map<string, Route>([['status', {
      targets: [], moveInputIds: [], statusActivityIds: ['first', 'second'], reply: '还在查。',
    }]]));
    const notice = vi.fn(async (..._args: Parameters<NonNullable<AgentBotDuplexPorts['notice']>>) => {});
    h.port.notice = notice;
    h.port.skip = vi.fn(async () => {});
    await h.send('status');
    await vi.waitFor(() => expect(notice).toHaveBeenCalledOnce());
    expect(notice.mock.calls[0]?.[2]).toEqual({
      rootId: 'first', inputIds: ['status'], ownerNotice: true,
      coveredGoals: [{ rootId: 'second', inputIds: ['status'] }],
    });
  });

  it('keeps an immediate notice when binding skips every selected target', async () => {
    const h = harness(new Map<string, Route>([['request', {
      targets: [{ new: { kind: 'question', goal: '查平台' } }], moveInputIds: [], reply: '我先帮你核对平台。',
    }]]));
    const notice = vi.fn(async (..._args: Parameters<NonNullable<AgentBotDuplexPorts['notice']>>) => {});
    h.port.notice = notice;
    h.port.bind = async () => [];
    await h.send('request');
    await vi.waitFor(() => expect(notice).toHaveBeenCalledOnce());
    expect(notice.mock.calls[0]?.[2]).toBeUndefined();
  });

  it.each([
    ['请开独立活动「验收双模型只读审查」。', '验收双模型只读审查', 694],
    ['新建独立活动「双审复验」。', '双审复验', 297],
  ])('routes a single project request when the discriminator copies the instructions into its title (%s)', async (opening, title, goalLength) => {
    const h = harness(new Map());
    const text = opening + '在已登记项目派发给同一 Lead。Astra 与 Neon 分别只读审查同一候选，登记等待后交回原活动。';
    const goal = title + '：' + '只读检查后登记等待并回报原活动'.repeat(goalLength).slice(0, goalLength - title.length - 1);
    h.port.decide = vi.fn(async () => ({
      targets: [{ new: { kind: 'question' as const, goal }, context: { activities: [], inputs: [] } }], moveInputIds: [],
    }));
    const run = h.stage('root');
    const settled = h.expectSettlement('root');
    await h.duplex.submit({ clientId: 'root', text }, h.port);
    expect(await run.started).toMatchObject({ rootId: 'root', goal: goal.slice(0, 237) + '...', inputs: [{ clientId: 'root', text }] });
    expect(h.port.decide).toHaveBeenCalledOnce();
    expect([...h.bound]).toEqual([['root', 'root']]);
    run.finish('Review coordinated');
    await expect(settled).resolves.toBe('completed');
  });

  it('routes an explicit closeout to the exact activity and runs the archive hook after publication and settlement', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'activity-a', goal: 'A' }, { id: 'activity-b', goal: 'B' }];
    h.port.resolveTarget = async () => ({ goal: 'B' });
    h.port.decide = async input => {
      expect(input.activityRootId).toBe('activity-b');
      h.routeLog.push(input.clientId);
      return append('activity-b');
    };
    const finished = deferred<void>();
    h.port.afterPublishSettle = async (root, inputs, result, delegated, idle) => {
      expect({ root, result, delegated }).toEqual({ root: 'activity-b', result: 'completed', delegated: false });
      expect(idle()).toBe(true);
      expect(h.timeline).toContain('assistant:activity-b:finish:report');
      expect(inputs.map(input => input.clientId)).toEqual(['finish']);
      finished.resolve();
      return { archived: true };
    };
    const run = h.stage('finish');
    await h.duplex.submit({ clientId: 'finish', text: '收尾并归档', replyToClientId: 'quoted-result', activityRootId: 'activity-b' }, h.port);
    const selected = await run.started;
    expect(selected.rootId).toBe('activity-b');
    expect(selected.closeoutIntent).toBeUndefined();
    selected.promoteControl();
    expect(h.routeLog).toEqual(['finish']);
    run.finish('report');
    await finished.promise;
  });

  it.each(['cancel'] as const)('interrupts only the selected lane for %s', async intent => {
    const h = harness(new Map<string, Route>([['A', project], ['B', project],
      ['stop', { targets: [{ activityId: 'A', intent }], moveInputIds: [] }]]));
    h.port.decide = async input => {
      if (input.clientId === 'stop') return { targets: [{ activityId: 'A', intent }], moveInputIds: [] };
      return input.clientId === 'A' ? project : project;
    };
    const started = deferred<void>();
    const unrelated = deferred<string>();
    h.port.resolveTarget = async () => ({ goal: 'A' });
    h.port.run = async (batch, signal) => {
      if (batch.cancelIntent || batch.closeoutIntent) return 'stopped';
      if (batch.rootId === 'B') return unrelated.promise;
      started.resolve();
      return new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Stopped')), { once: true }));
    };
    const cancelled = h.expectSettlement('A');
    const receipt = h.expectPublication('stop');
    await h.send('A');
    await started.promise;
    const otherReceipt = h.expectPublication('B');
    await h.send('B');
    await h.duplex.submit({ clientId: 'stop', text: intent, activityRootId: 'A' }, h.port);
    expect(await cancelled).toBe('interrupted');
    expect(await receipt).toBe('stopped');
    unrelated.resolve('B delivered');
    expect(await otherReceipt).toBe('B delivered');
    expect(h.bound.get('stop')).toBe('A');
  });

  it.each(['closeout_only', 'closeout', 'archive_only'] as const)('queues %s behind the current work without cancelling it', async intent => {
    const h = harness(new Map<string, Route>([['A', project], ['finish', {
      targets: [{ activityId: 'A', intent }], moveInputIds: [],
    }]]));
    const running = h.stage('A');
    const work = h.expectSettlement('A');
    const finish = h.stage('finish');
    const published = h.expectPublication('finish');
    await h.send('A');
    await running.started;
    await h.send('finish');
    await vi.waitFor(() => expect(h.bound.get('finish')).toBe('A'));
    expect(h.timeline.some(item => item.includes(':finish:'))).toBe(false);
    running.finish('Existing work completed');
    expect(await work).toBe('completed');
    expect((await finish.started).closeoutIntent).toBe(intent);
    finish.finish('Closeout checked');
    expect(await published).toBe('Closeout checked');
  });

  it('skips an already archived lifecycle target while continuing an open target', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'current', goal: 'Current activity' }, { id: 'archived', goal: 'Archived activity' }];
    h.port.decide = async () => ({
      targets: [
        { activityId: 'current', intent: 'closeout' },
        { activityId: 'archived', intent: 'closeout' },
      ],
      moveInputIds: [],
    });
    h.port.authorize = async (_input, actions) => actions.map(({ id, action }) => ({
      id, action, retain: false, scope: 'each',
      ...(id === 'archived' && { alreadyArchived: true as const }),
    }));
    const archivedNotice = vi.fn(async () => {});
    h.port.archivedNotice = archivedNotice;
    const run = h.stage('request');
    const published = h.expectPublication('request');
    await h.send('request');
    const selected = await run.started;
    expect(selected.rootId).toBe('current');
    expect(selected.closeoutIntent).toBe('closeout');
    expect(archivedNotice).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'request' }), 'archived');
    run.finish('Current closeout completed');
    await expect(published).resolves.toBe('Current closeout completed');
  });

  it('keeps an unfinished execution running when the archive button is pressed', async () => {
    const h = harness(new Map<string, Route>([['A', project]]));
    const active = h.stage('A');
    const settled = h.expectSettlement('A');
    await h.send('A');
    await active.started;
    const write = vi.fn(async () => 'ok' as const);
    expect(await h.duplex.changeArchive(h.port.sessionId, 'A', true, write, true)).toBe('busy');
    expect(await h.duplex.changeArchive(h.port.sessionId, 'A', true, write)).toBe('busy');
    expect(write).not.toHaveBeenCalled();
    active.finish('verified answer');
    expect(await settled).toBe('completed');
    expect(h.timeline).toContain('assistant:A:A:verified answer');
    await vi.waitFor(async () => expect(await h.duplex.changeArchive(h.port.sessionId, 'A', true, write)).toBe('ok'));
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('keeps archive-only separate from complete closeout via control_goal contracts', () => {
    const route: Route = { targets: [{ activityId: 'question', intent: 'archive_only', mode: 'now' }], moveInputIds: [] };
    expect(route).toMatchObject({ targets: [{ activityId: 'question', intent: 'archive_only' }] });
  });

  it('serializes archive with incoming input and leaves archived roots out of unrelated routing', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'original', goal: 'Original activity' }];
    const seen = new Map<string, string[]>();
    h.port.decide = async (input, candidates) => {
      seen.set(input.clientId, candidates.map(item => item.id));
      if (input.activityRootId === 'original') return append('original');
      return input.clientId === 'first' ? append('original') : question;
    };
    const routing = deferred<void>();
    h.barrier(routing.promise);
    const run = h.stage('first');
    const finished = h.expectSettlement('first');
    const write = vi.fn(async () => 'ok' as const);
    await h.send('first');
    const change = () => h.duplex.changeArchive(h.port.sessionId, 'original', true, write, true);
    expect(await change()).toBe('busy');
    routing.resolve();
    expect(await run.started).toMatchObject({ rootId: 'original' });
    expect(await change()).toBe('busy');
    expect(write).not.toHaveBeenCalled();
    run.finish('Original reply');
    expect(await finished).toBe('completed');
    await vi.waitFor(async () => expect(await change()).toBe('ok'));

    const updating = deferred<'ok'>();
    const changeStarted = deferred<void>();
    const secondArchive = h.duplex.changeArchive(h.port.sessionId, 'original', true, async () => {
      changeStarted.resolve();
      return updating.promise;
    });
    await changeStarted.promise;
    const unrelated = h.expectSettlement('new');
    const newInput = h.send('new');
    expect(h.timeline).not.toContain('user:new');
    updating.resolve('ok');
    await secondArchive;
    await newInput;
    expect(await unrelated).toBe('completed');
    expect(seen.get('new')).not.toContain('original');
    let archived = true;
    h.port.resolveTarget = async rootId => {
      if (archived) throw new Error('Archived Agent Bot activities cannot receive new instructions.');
      return { goal: `Goal ${rootId}` };
    };
    const rejectedSupplement = h.expectSettlement('archived-follow-up');
    await h.duplex.submit({ clientId: 'archived-follow-up', text: 'Continue archived', activityRootId: 'original' }, h.port);
    expect(await rejectedSupplement).toBe('failed');
    expect(h.bound.has('archived-follow-up')).toBe(false);

    archived = false;
    await h.duplex.changeArchive(h.port.sessionId, 'original', false, async () => 'ok');
    const supplement = h.expectPublication('follow-up');
    await h.duplex.submit({ clientId: 'follow-up', text: 'Continue this', activityRootId: 'original' }, h.port);
    await supplement;
    expect(h.bound.get('follow-up')).toBe('original');
  });

  it('treats a quoted archived activity as read-only background instead of a candidate or closeout target', async () => {
    const h = harness(new Map());
    const decide = vi.fn<AgentBotDuplexPorts['decide']>(async (input, candidates, _signal, quotedId, quotedContext) => {
      expect(candidates.some(candidate => candidate.id === 'archived-root')).toBe(false);
      expect(quotedId).toBeUndefined();
      expect(quotedContext).toMatchObject({ archivedActivityId: 'archived-root', quotedActivityState: 'archived' });
      return { kind: 'question', goal: `New from ${input.clientId}` };
    });
    h.port.decide = decide;
    h.port.resolveQuotedActivity = async input => input.replyToClientId === 'archived-reply'
      ? { id: 'archived-root', goal: 'Archived goal', archived: true, conclusion: 'Old answer', status: 'settled' }
      : undefined;

    const first = h.stage('from-quote');
    const pubFirst = h.expectPublication('from-quote');
    await h.duplex.submit({ clientId: 'from-quote', text: 'Ask based on old output', replyToClientId: 'archived-reply' }, h.port);
    expect(await first.started).toMatchObject({ rootId: 'from-quote' });
    first.finish('New answer');
    await pubFirst;

    const closeoutText = h.stage('quote-closeout-words');
    const pubCloseoutText = h.expectPublication('quote-closeout-words');
    await h.duplex.submit({ clientId: 'quote-closeout-words', text: '收尾并归档', replyToClientId: 'archived-reply' }, h.port);
    expect(await closeoutText.started).toMatchObject({ rootId: 'quote-closeout-words' });
    closeoutText.finish('Handled separately');
    await pubCloseoutText;

    expect(decide).toHaveBeenCalledTimes(2);
    expect(h.bound.get('from-quote')).toBe('from-quote');
    expect(h.bound.get('quote-closeout-words')).toBe('quote-closeout-words');
    h.duplex.abortAll();
  });

  it('classifies a pinned supplement while keeping the selected target fixed', async () => {
    const h = harness(new Map());
    h.port.resolveTarget = async rootId => {
      if (rootId !== 'older-root' && rootId !== 'foreign-root') throw new Error('Unknown activity');
      return { goal: 'Original goal' };
    };
    const resolveQuote = vi.fn(async () => ({ id: 'quoted-root', goal: 'Quoted goal' }));
    h.port.resolveQuotedActivity = resolveQuote;
    const decide = vi.fn(async input => {
      expect(input.activityRootId).toBe('older-root');
      h.routeLog.push(input.clientId);
      return append('older-root');
    });
    h.port.decide = decide;
    const first = h.stage('follow-up');
    const publication = h.expectPublication('follow-up');
    await h.duplex.submit({ clientId: 'follow-up', text: 'New requirement', activityRootId: 'older-root',
      replyToClientId: 'quoted-reply' }, h.port);
    expect(await first.started).toMatchObject({
      rootId: 'older-root', inputs: [{ replyToClientId: 'quoted-reply' }],
    });
    expect(resolveQuote).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledOnce();
    expect(h.routeLog).toEqual(['follow-up']);
    first.finish('New answer');
    expect(await publication).toBe('New answer');
    const rejected = h.expectSettlement('wrong');
    await h.duplex.submit({ clientId: 'wrong', text: 'Wrong root', activityRootId: 'foreign-root' }, h.port);
    expect(await rejected).toBe('failed');
    expect(h.bound.has('wrong')).toBe(false);
    expect(h.routeLog).toEqual(['follow-up']);
  });

  it('admits five inputs while blocked, deduplicates retries, and lets a fast answer finish ahead of the project', async () => {
    const h = harness(new Map([['A', project], ['B', question], ['C', append('A')], ['D', question], ['E', question]]));
    const unblock = deferred<void>();
    h.barrier(unblock.promise);
    const a = h.stage('A');
    const combined = h.stage('A+C');
    const b = h.expectPublication('B');
    const final = h.expectPublication('A+C');
    const allRouted = deferred<void>();
    const bind = h.port.bind;
    h.port.bind = async (input, root) => {
      await bind(input, root);
      if (input.clientId === 'E') allRouted.resolve();
    };
    await Promise.all(['A', 'B', 'C', 'D', 'E', 'B'].map(id => h.send(id)));
    expect(h.timeline).toEqual(['user:A', 'user:B', 'user:C', 'user:D', 'user:E']);
    expect(h.routeLog).toEqual([]);
    unblock.resolve();
    await a.started;
    expect(await b).toBe('B');
    await allRouted.promise;
    expect(h.bound.get('C')).toBe('A');
    expect(h.routeLog).toEqual(['A', 'B', 'C', 'D', 'E']);
    a.finish('stale partial');
    const work = await combined.started;
    expect(work.kind).toBe('project');
    expect(work.inputs.map(input => input.text)).toEqual(['input A', 'input C']);
    combined.finish('A and C');
    expect(await final).toBe('A and C');
    expect(h.timeline.filter(message => message.includes('assistant:A:'))).toEqual(['assistant:A:A+C:A and C']);
    h.duplex.abortAll();
  });

  it('publishes completed work and admits an explicit supplement while unrelated classification waits', async () => {
    const h = harness(new Map([['A', question], ['B', question]]));
    const first = h.stage('A');
    const supplement = h.stage('pinned');
    const classified = deferred<void>();
    const decide = h.port.decide;
    h.port.resolveTarget = async () => ({ goal: question.goal });
    h.port.decide = async (input, activities, signal, quote, context) => {
      if (input.clientId === 'B') await classified.promise;
      if (input.clientId === 'pinned') {
        expect(input.activityRootId).toBe('A');
        return append('A');
      }
      return decide(input, activities, signal, quote, context);
    };
    const answer = h.expectPublication('A');
    await h.send('A');
    await first.started;
    await h.send('B');
    first.finish('completed work');
    expect(await answer).toBe('completed work');
    await h.duplex.submit({ clientId: 'pinned', text: 'Add evidence', activityRootId: 'A' }, h.port);
    classified.resolve();
    expect(await supplement.started).toMatchObject({ rootId: 'A' });
    supplement.finish('follow-up result');
    h.duplex.abortAll();
  });

  it('publishes a later addition independently without changing the already published reply', async () => {
    const h = harness(new Map([['A', question], ['B', append('A')]]));
    const first = h.expectPublication('A');
    const second = h.stage('B');
    const last = h.expectPublication('B');
    await h.send('A');
    await first;
    await h.send('B');
    expect((await second.started).conclusion).toBe('A');
    second.finish('follow-up');
    await last;
    expect(h.timeline).toEqual(['user:A', 'assistant:A:A:A', 'user:B', 'assistant:A:B:follow-up']);
    h.duplex.abortAll();
  });

  it('moves incorrectly routed in-flight content before publishing a combined answer', async () => {
    const h = harness(new Map([['A', question], ['B', question], ['C', append('A', ['B'])]]));
    const a = h.stage('A');
    const b = h.stage('B');
    const correction = h.stage('A+B+C');
    const result = h.expectPublication('A+B+C');
    await h.send('A');
    await h.send('B');
    await Promise.all([a.started, b.started]);
    const bound = deferred<void>();
    const bind = h.port.bind;
    h.port.bind = async (input, root) => {
      await bind(input, root);
      if (input.clientId === 'B' && root === 'A') bound.resolve();
    };
    await h.send('C');
    await bound.promise;
    a.finish('old A');
    b.finish('old B');
    await correction.started;
    correction.finish('corrected');
    await result;
    expect(h.timeline.filter(message => message.startsWith('assistant:'))).toEqual(['assistant:A:A+B+C:corrected']);
    h.duplex.abortAll();
  });

  it('marks an unconfirmed input as failed so the next input can still complete', async () => {
    const h = harness(new Map([['B', question]]));
    const failure = h.expectSettlement('A');
    const answer = h.expectPublication('B');
    await h.send('A');
    await h.send('B');
    expect(await failure).toBe('failed');
    expect(await answer).toBe('B');
    h.duplex.abortAll();
  });

  it('reports an interrupted routing model without treating a partial decision as an authorization problem', async () => {
    const h = harness(new Map());
    h.port.notice = vi.fn(async () => {});
    h.port.decide = async (_, _activities, signal) => {
      await runAgentBotModel(async host => ({
        id: 'model', resumed: false, close: async () => {},
        call: async () => {
          host.emit({ type: 'text', data: 'partial draft' });
          host.emit({ type: 'turn_end', data: { status: 'failed' } });
        },
      }), 'classify', signal);
      return { targets: [], moveInputIds: [] };
    };
    const failure = h.expectSettlement('A');
    await h.send('A');
    expect(await failure).toBe('failed');
    expect(h.port.notice).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'A' }), { issue: 'unavailable' });
    expect(h.bound.size).toBe(0);
    h.duplex.abortAll();
  });

  it('surfaces the configured main-chat model and how to recover when it is unavailable', async () => {
    const h = harness(new Map());
    h.port.notice = vi.fn(async () => {});
    const clarification = 'The main-chat model “gpt-x” is unavailable. Choose another model or return to following the default, then try again.';
    h.port.decide = async () => { throw new AgentBotRouterModelUnavailable('gpt-x', clarification); };
    const failure = h.expectSettlement('A');
    await h.send('A');
    expect(await failure).toBe('failed');
    expect(h.port.notice).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'A' }), {
      issue: 'routerModel',
      clarification,
    });
    expect(h.bound.size).toBe(0);
    h.duplex.abortAll();
  });

  it('reports a complete model result only after the terminal event and rejects a tool request from the discriminator', async () => {
    const opened = deferred<Parameters<Parameters<typeof runAgentBotModel>[0]>[0]>();
    const reply = runAgentBotModel(async host => {
      opened.resolve(host);
      return { id: 'model', resumed: false, close: async () => {}, call: async () => {} };
    }, 'classify', new AbortController().signal);
    const published = vi.fn();
    void reply.then(published);
    const host = await opened.promise;
    await expect(host.invoke('dispatch_project', {})).rejects.toThrow('discriminator has no tools');
    host.emit({ type: 'text', data: 'unpublished working note' });
    host.emit({ type: 'tool_started' });
    host.emit({ type: 'text', data: '{"kind":' });
    expect(published).not.toHaveBeenCalled();
    host.emit({ type: 'text', data: '"question","goal":"terms"}' });
    host.emit({ type: 'turn_end', data: { status: 'completed' } });
    expect(await reply).toBe('{"kind":"question","goal":"terms"}');
  });
});


it('invalidates the routing context after rejected actions and rejected decisions', async () => {
  const h = harness(new Map());
  h.port.notice = vi.fn(async () => {});
  h.port.skip = vi.fn(async () => {});
  h.port.rejectRouting = vi.fn(async () => {});
  h.port.decide = async () => ({
    targets: [], moveInputIds: [], reply: '已派发。',
    actionFailures: [{ tool: 'dispatch_task', errorCode: 'INVALID_ARGS', reason: 'constraints must be verbatim' }],
  });
  await h.send('failed-action');
  await vi.waitFor(() => expect(h.port.rejectRouting).toHaveBeenCalledTimes(1));
  expect(h.port.rejectRouting).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'failed-action' }));

  h.port.bind = async () => { throw new Error('binding rejected'); };
  h.port.failRouting = vi.fn(async () => true);
  h.port.decide = async () => ({ targets: [{ new: { kind: 'question', goal: '目标' } }], moveInputIds: [] });
  await h.send('rejected-decision');
  await vi.waitFor(() => expect(h.port.rejectRouting).toHaveBeenCalledTimes(2));
  expect(h.port.rejectRouting).toHaveBeenLastCalledWith(expect.objectContaining({ clientId: 'rejected-decision' }));
  h.duplex.abortAll();
});

it('restores an already-bound goal without rerouting it ahead of a new message', async () => {
  const h = harness(new Map([['B', { kind: 'question', goal: 'New topic' }]]));
  h.port.restorePending = async () => [{ input: { clientId: 'A', text: '', attachmentNames: ['screenshot.png'] }, rootId: 'A-root' }];
  const nativeRun = vi.spyOn(h.port, 'run');
  const restored = h.expectPublication('A');
  const fresh = h.expectPublication('B');
  await h.send('B');
  await Promise.all([restored, fresh]);
  expect(h.routeLog).toEqual(['B']);
  expect(h.bound.has('A')).toBe(false);
  expect(nativeRun).toHaveBeenCalledWith(expect.objectContaining({
    rootId: 'A-root', inputs: [{ clientId: 'A', text: '', attachmentNames: ['screenshot.png'] }],
  }), expect.any(AbortSignal));
  expect(h.timeline.some(event => event === 'user:A')).toBe(false);
  h.duplex.abortAll();
});

it('resumes an accepted cloud message without requiring another send', async () => {
  const input = { clientId: 'chat-direct:agent-bot:source', text: 'from phone' };
  const goal = { kind: 'question', goal: 'Cloud question' } as const;
  const h = harness(new Map([[input.clientId, goal]]));
  const published = h.expectPublication(input.clientId);
  const receive = vi.fn(async () => 'duplicate' as const);
  const port = { ...h.port, receive, restorePending: async () => [{ input }] };

  await h.duplex.submit(undefined, port);
  await published;
  await Promise.all([h.duplex.submit(input, port), h.duplex.submit(input, port)]);
  expect(h.routeLog).toEqual([input.clientId]);
  expect(h.timeline).toEqual([`assistant:${input.clientId}:${input.clientId}:${input.clientId}`]);
});

it('asks the last turn to cover every earlier unpublished request', () => {
  const inputs = [
    { clientId: 'a', text: 'Which tasks are unfinished?' },
    { clientId: 'b', text: 'Which tasks are currently running?' },
  ];
  expect(agentBotMergedReplyInstruction(inputs, 'a')).toBe('');
  expect(agentBotMergedReplyInstruction(inputs, 'b')).toContain('Which tasks are unfinished?');
  const combined = agentBotMergedReplyInstruction(inputs, 'b');
  expect(combined).toContain('current request');
  expect(combined).toContain('action=reply_scope');
  for (const kind of ['chat', 'delivery', 'progress', 'question', 'attention']) expect(combined).toContain(kind);
  expect(combined).toContain('including this final input: b');
  expect(agentBotMergedReplyInstruction([inputs[1]!], 'b')).toBe('');
});

it('pins an evicted quoted activity for the classifier and can append to it', async () => {
  const h = harness(new Map());
  const decide = vi.fn<AgentBotDuplexPorts['decide']>(async (_input, candidates, _signal, quoted) => {
    if (!quoted) return question;
    expect(candidates.some(candidate => candidate.id === quoted)).toBe(true);
    return append(quoted);
  });
  h.port.resolveQuotedActivity = async input => input.replyToClientId === 'older-reply'
    ? {
      id: 'older-root',
      goal: 'Earlier settled investigation',
      conclusion: 'Initial conclusion',
      status: 'settled',
      projects: [{ id: 'proj-old', title: 'Old project', state: 'completed' }],
    }
    : undefined;
  h.port.decide = decide;
  let suppressPublish = false;
  const basePublish = h.port.publish;
  h.port.publish = async (root, inputs, text) => {
    if (suppressPublish) return { published: false, delegated: true, delivered: false };
    return basePublish(root, inputs, text);
  };

  for (let i = 1; i <= 13; i++) {
    const id = `filler-${i}`;
    const pub = h.expectPublication(id);
    await h.send(id);
    await pub;
  }
  decide.mockClear();

  const stageFollowUp = h.stage('followup-quoted');
  const pubFollowUp = h.expectPublication('followup-quoted');
  await h.duplex.submit({
    clientId: 'followup-quoted',
    text: 'Check one more thing on the older task',
    replyToClientId: 'older-reply',
  }, h.port);
  expect(await stageFollowUp.started).toMatchObject({ rootId: 'older-root', conclusion: 'Initial conclusion',
    inputs: [{ replyToClientId: 'older-reply' }] });
  stageFollowUp.finish('Follow-up answer');
  await pubFollowUp;

  suppressPublish = true;
  const suppressedStage = h.stage('suppressed-turn');
  const suppressedSettled = h.expectSettlement('suppressed-turn');
  await h.duplex.submit({
    clientId: 'suppressed-turn',
    text: 'Delegate to project',
    replyToClientId: 'older-reply',
  }, h.port);
  await suppressedStage.started;
  suppressedStage.finish('Intermediate delegation acknowledgement');
  expect(await suppressedSettled).toBe('completed');

  suppressPublish = false;
  const afterStage = h.stage('after-suppressed');
  const afterPub = h.expectPublication('after-suppressed');
  await h.duplex.submit({
    clientId: 'after-suppressed',
    text: 'Inspect status again',
    replyToClientId: 'older-reply',
  }, h.port);
  expect(await afterStage.started).toMatchObject({ rootId: 'older-root', conclusion: 'Follow-up answer' });
  afterStage.finish('Still older');
  await afterPub;
  expect(decide.mock.calls.map(call => call[3])).toEqual(['older-root', 'older-root', 'older-root']);
  h.duplex.abortAll();
});

it.each([true, false])('uses automatic routing for quotes whether or not the source belongs to an activity (%s)', async linked => {
  const h = harness(new Map([['follow-up', question]]));
  const resolveQuote = vi.fn(async () => linked ? { id: 'original-root', goal: 'Previous goal' } : undefined);
  h.port.resolveQuotedActivity = resolveQuote;
  const turn = h.stage('follow-up');
  const publication = h.expectPublication('follow-up');
  const replyToClientId = linked ? 'duplex-reply' : 'legacy-reply';
  await h.duplex.submit({ clientId: 'follow-up', text: 'A different question', replyToClientId }, h.port);
  expect(await turn.started).toMatchObject({ rootId: 'follow-up', inputs: [{ replyToClientId }] });
  expect(h.routeLog).toEqual(['follow-up']);
  expect(resolveQuote).toHaveBeenCalledTimes(1);
  turn.finish('New answer');
  await publication;
  h.duplex.abortAll();
});



it('binds two targets atomically, runs each part once and independently restores a selected target', async () => {
  const decision: Route = { targets: [
    { activityId: 'original', part: 'Finish original' },
    { new: project, part: 'Review separately', context: { activities: ['original'], inputs: [] } },
  ], moveInputIds: [] };
  const h = harness(new Map([['combined', decision]]));
  const bind = vi.fn(h.port.bind);
  h.port.bind = bind;
  h.port.resolveQuotedActivity = async () => ({ id: 'original', goal: 'Original' });
  const runs = new Map<string, AgentBotDuplexRun>();
  const both = deferred<void>();
  h.port.run = async batch => {
    runs.set(batch.rootId, batch);
    if (runs.size === 2) both.resolve();
    return batch.goal;
  };
  const results: string[] = [];
  const published = deferred<void>();
  h.port.publish = async (root, _, answer) => {
    results.push(root + ': ' + answer);
    if (results.length === 2) published.resolve();
    return { published: true, delegated: false, delivered: true };
  };
  const input = { clientId: 'combined', text: 'Finish original and review separately', replyToClientId: 'quote' };
  await h.duplex.submit(input, h.port);
  await both.promise;
  await h.duplex.submit(input, h.port);
  await published.promise;
  expect(bind).toHaveBeenCalledTimes(1);
  expect(bind).toHaveBeenCalledWith(input, 'original', expect.arrayContaining([
    expect.objectContaining({ rootId: 'original', part: 'Finish original' }),
    expect.objectContaining({ rootId: 'combined', new: project, part: 'Review separately' }),
  ]), expect.any(Map));
  expect([...results].sort()).toEqual(['combined: ' + project.goal, 'original: Original']);
  expect(runs.get('original')?.inputs[0]?.part).toBe('Finish original');
  expect(runs.get('combined')?.inputs[0]?.part).toBe('Review separately');
  h.duplex.abortAll();

  const resumed = harness(new Map());
  const replayed = resumed.stage('combined');
  const done = resumed.expectPublication('combined');
  resumed.port.restorePending = async () => [{ input, targets: [{
    rootId: 'combined', new: project, part: 'Review separately', state: 'running',
    context: { activities: ['original'], inputs: ['first-turn'] },
  }] }];
  await resumed.duplex.submit(undefined, resumed.port, true);
  expect(await replayed.started).toMatchObject({ rootId: 'combined', goal: project.goal, inputs: [{ part: 'Review separately' }] });
  replayed.finish('Restored');
  expect(await done).toBe('Restored');
  expect(resumed.routeLog).toEqual([]);
  expect(resumed.bound.size).toBe(0);
  resumed.duplex.abortAll();
});


it('anchors replies to a split input even when a target already has an unpublished draft', async () => {
  const h = harness(new Map<string, Route>([
    ['A', question],
    ['combined', { targets: [
      { activityId: 'A', part: 'Continue A' },
      { new: question, part: 'Investigate independently' },
    ], moveInputIds: [] }],
  ]));
  const prior = h.stage('A');
  const priorReply = h.expectPublication('A');
  const published = deferred<void>();
  const replies: string[] = [];
  const original = h.port.publish;
  h.port.publish = async (root, inputs, text) => {
    const result = await original(root, inputs, text);
    if (inputs.some(input => input.clientId === 'combined')) {
      replies.push(root + ':' + inputs.map(input => input.clientId).join(','));
      if (replies.length === 2) published.resolve();
    }
    return result;
  };
  await h.send('A');
  await prior.started;
  await h.send('combined');
  prior.finish('First draft');
  await priorReply;
  await published.promise;
  expect(replies.sort()).toEqual(['A:combined', 'combined:combined']);
  h.duplex.abortAll();
});

it('binds agreed per-target modes from the model as one persisted discussion group', async () => {
  const targets = ['Cost', 'Access', 'Safety'].map(speakerLabel => ({
    new: question, part: speakerLabel, speakerLabel, collaborationMode: 'round_robin',
    collaborationRole: speakerLabel === 'Access' ? 'moderator' : 'participant',
  }));
  const route: Route = { targets: targets.map(t => ({ ...t, collaborationMode: 'round_robin' as const, collaborationRole: t.collaborationRole as 'moderator' | 'participant', context: { activities: [], inputs: [] } })), moveInputIds: [] };
  const h = harness(new Map([['discussion', route]]));
  const bind = vi.fn(h.port.bind);
  h.port.bind = bind;
  await h.send('discussion');
  await vi.waitFor(() => expect(bind).toHaveBeenCalledOnce());
  expect(bind.mock.calls[0]?.[2]).toMatchObject(targets.map(({ speakerLabel }) => ({
    speakerLabel, collaborationMode: 'round_robin', correlationId: 'discussion',
  })));
  expect(new Set(bind.mock.calls[0]?.[2]?.map(target => target.rootId)).size).toBe(3);

  h.duplex.abortAll();
});

it('allocates distinct persistent roots and grants the reviewer its peers', async () => {
  const route: Route = {
    targets: ['One', 'Reviewer', 'Two'].map(speakerLabel => ({
      new: question, part: speakerLabel, speakerLabel,
      collaborationMode: 'compete_and_review' as const,
      collaborationRole: speakerLabel === 'Reviewer' ? 'reviewer' as const : 'participant' as const,
      context: { activities: [], inputs: [] },
    })),
    moveInputIds: [],
  };
  const h = harness(new Map([['combined', route]]));
  const bind = vi.fn(h.port.bind);
  h.port.bind = bind;
  await h.send('combined');
  await vi.waitFor(() => expect(bind).toHaveBeenCalledTimes(1));
  const roots = bind.mock.calls[0]?.[2] ?? [];
  expect(roots.map(root => root.speakerLabel)).toEqual(['One', 'Reviewer', 'Two']);
  expect(new Set(roots.map(root => root.rootId)).size).toBe(3);
  expect(roots[0]?.rootId).toBe('combined');
  expect(roots[1]).toMatchObject({
    rootInputId: 'combined',
    correlationId: 'combined',
    observedActivityIds: [roots[0]?.rootId, roots[2]?.rootId],
  });
  h.duplex.abortAll();
});

it('queues follow-ups after tool use and keeps the published update delegated', async () => {
  const h = harness(new Map([['A', question], ['B', append('A')]]));
  const first = h.stage('A');
  const second = h.stage('B');
  const settle = vi.fn(h.port.settle);
  h.port.settle = settle;
  const answer = h.port.publish;
  h.port.publish = async (root, inputs, text) => {
    await answer(root, inputs, text);
    return { published: true, delegated: true, delivered: false };
  };
  await h.send('A');
  (await first.started).markToolStarted();
  await h.send('B');
  await vi.waitFor(() => expect(h.bound.get('B')).toBe('A'));
  first.finish('Checking now');
  expect(await second.started).toMatchObject({ inputs: [{ clientId: 'B' }], conclusion: undefined });
  expect(settle).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'A' }), 'A', 'completed', true);
  second.finish('');
  h.duplex.abortAll();
});

it('accepts empty routing decisions and rejects corrections without a destination', async () => {
  const decision: Route = { targets: [], moveInputIds: [] };
  expect(decision).toEqual({ targets: [], moveInputIds: [] });
  const h = harness(new Map([['quiet', decision]]));
  h.port.skip = vi.fn(async () => undefined);
  await h.send('quiet');
  await vi.waitFor(() => expect(h.port.skip).toHaveBeenCalledOnce());
  expect(h.bound.size).toBe(0);
  h.duplex.abortAll();
});

it('cannot route an activity receipt back to its source', async () => {
  const h = harness(new Map());
  const receipt = { messageId: 'receipt', rootId: 'source', depth: 1, ownerInputId: 'input' };
  h.port.restoreActivities = async () => ['source', 'other'].map(id => ({ id, goal: id }));
  h.port.decide = vi.fn(async () => ({ targets: [{ activityId: 'source' }], moveInputIds: [] }));
  h.port.warn = vi.fn();
  await h.duplex.submit({ clientId: 'automatic', text: 'Receipt', receipt }, h.port);
  await vi.waitFor(() => expect(h.port.warn).toHaveBeenCalled());
  expect(h.port.decide).toHaveBeenCalledWith(expect.objectContaining({ receipt }),
    [expect.objectContaining({ id: 'source' }), expect.objectContaining({ id: 'other' })],
    expect.any(AbortSignal), undefined, { appendableActivityIds: new Set(['other']) });
  expect(h.bound.size).toBe(0);
  h.duplex.abortAll();
});



it('waits for the whole wave and starts each speaker with the same earlier posts', async () => {
  const lastSpeaker = deferred<AgentBotDiscussionPost>();
  const calls: Array<[number, string[]]> = [];
  const posts = runAgentBotDiscussion(['A', 'B', 'C'], {
    next: async (_, round) => round <= 2 ? { question: 'Compare evidence' } : 'summarize',
    read: async turn => turn.hopCount === 0 ? { rootId: 'A', text: 'A already spoke' } : undefined,
    contribute: async (turn, prior) => {
      calls.push([turn.hopCount, prior.map(post => post.rootId)]);
      if (turn.hopCount === 2) return lastSpeaker.promise;
      return { rootId: turn.rootId, text: 'Proposal', agrees: turn.hopCount >= 3 };
    },
  });
  await vi.waitFor(() => expect(calls).toEqual([[1, []], [2, []]]));
  lastSpeaker.resolve({ rootId: 'C', text: 'Last proposal', agrees: false });
  expect(await posts).toHaveLength(6);
  expect(calls.slice(2)).toEqual([[3, ['A', 'B', 'C']], [4, ['A', 'B', 'C']], [5, ['A', 'B', 'C']]]);
  expect(readAgentBotDiscussionPost('{"text":"Nothing to add","hasNewInformation":false}')).toMatchObject({ hasNewInformation: false });
});

it('never starts a partial wave after exhausting the automatic budget', async () => {
  const contribute = vi.fn(async turn => ({ rootId: turn.rootId, text: 'Disagreement' }));
  const onLimit = vi.fn();
  const posts = await runAgentBotDiscussion(['A', 'B', 'C'], {
    read: async () => undefined, contribute, onLimit, next: async () => ({ question: 'Remaining risks?' }),
    reserve: async (_wave, round) => round <= 1,
  });
  expect(posts).toHaveLength(3);
  expect(contribute).toHaveBeenCalledTimes(3);
  expect(onLimit).toHaveBeenCalledOnce();
});

describe('closeout candidate isolation and concurrent status queries', () => {
  it('resumes the returning checkpoint after a silent closeout turn settles', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'activity-a', goal: 'Project work' }];
    h.port.resolveTarget = async () => ({ goal: 'Project work' });
    h.port.decide = async input => input.activityRootId === 'activity-a' ? append('activity-a') : question;
    const closeout = h.stage('owner-finish');
    const settled = deferred<void>();
    h.port.publish = vi.fn(async () => ({ published: false, delegated: false, delivered: false }));
    const mayRelease = deferred<void>();
    h.port.afterPublishSettle = async () => {
      settled.resolve();
      await mayRelease.promise;
      return { archived: false };
    };
    await h.duplex.submit({ clientId: 'owner-finish', text: '收尾', activityRootId: 'activity-a' }, h.port);
    const original = await closeout.started;
    expect(original.rootId).toBe('activity-a');
    original.promoteControl();
    const start = vi.fn(async () => ({ archived: true }));
    const prepare = vi.fn(async () => ({ mode: 'agent' as const, start }));
    const resumed = h.duplex.dispatchCloseout(h.port.sessionId, 'activity-a', prepare, true);
    closeout.finish('');
    await settled.promise;
    expect(h.port.publish).toHaveBeenCalledWith('activity-a', expect.any(Array), '');
    expect(prepare).not.toHaveBeenCalled();
    mayRelease.resolve();
    await expect(resumed).resolves.toBe('pending');
    expect(start).toHaveBeenCalledTimes(1);
    h.duplex.abortAll();
  });

  it('excludes a chat-initiated closing activity from appendable candidates and isolates status inquiries', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'activity-a', goal: 'Fix delivery pipeline' }];
    h.port.resolveTarget = async () => ({ goal: 'Fix delivery pipeline' });
    const decideCalls: Array<{
      inputId: string;
      candidates: string[];
      quotedId?: string;
      quotedContext?: unknown;
    }> = [];
    h.port.decide = async (input, candidates, _signal, quotedId, quotedContext) => {
      decideCalls.push({
        inputId: input.clientId,
        candidates: candidates.map(item => item.id),
        quotedId,
        quotedContext,
      });
      if (input.activityRootId === 'activity-a') return append('activity-a');
      return {
        targets: [{
          new: { kind: 'question', goal: 'Inspect activity-a closeout status' },
          context: { activities: ['activity-a'], inputs: [] },
        }],
        moveInputIds: [],
      };
    };
    const closeoutRun = h.stage('closeout-req');
    const inquiryRun = h.stage('status-inquiry');
    const archived = deferred<void>();
    h.port.afterPublishSettle = async (root, inputs, result, delegated, idle) => {
      if (root === 'activity-a') {
        expect(inputs.map(input => input.clientId)).toEqual(['closeout-req']);
        expect(result).toBe('completed');
        expect(delegated).toBe(false);
        expect(idle()).toBe(true);
        archived.resolve();
        return { archived: true };
      }
      return undefined;
    };

    await h.duplex.submit({ clientId: 'closeout-req', text: '收尾', activityRootId: 'activity-a' }, h.port);
    const activity = await closeoutRun.started;
    expect(activity.rootId).toBe('activity-a');
    activity.promoteControl();

    const inquiryPublished = h.expectPublication('status-inquiry');
    await h.duplex.submit({ clientId: 'status-inquiry', text: '查一下，这个收尾到底在收什么？' }, h.port);
    expect(await inquiryRun.started).toMatchObject({ rootId: 'status-inquiry' });
    expect(h.bound.get('status-inquiry')).toBe('status-inquiry');
    expect(decideCalls.filter(call => call.inputId !== 'closeout-req')).toEqual([{
      inputId: 'status-inquiry',
      candidates: ['activity-a'],
      quotedId: undefined,
      quotedContext: {
        appendableActivityIds: new Set(),
        closingActivities: [expect.objectContaining({ id: 'activity-a', closeoutInProgress: true })],
      },
    }]);

    inquiryRun.finish('activity-a 正在完成资源盘点并准备归档。');
    expect(await inquiryPublished).toBe('activity-a 正在完成资源盘点并准备归档。');

    closeoutRun.finish('activity-a 已完成收尾并归档。');
    await archived.promise;
    expect(h.timeline).toContain('assistant:activity-a:closeout-req:activity-a 已完成收尾并归档。');
    expect(h.timeline).toContain('assistant:status-inquiry:status-inquiry:activity-a 正在完成资源盘点并准备归档。');
    h.duplex.abortAll();
  });

  it('excludes a button-initiated closing activity even when quoted, waits for routing, and rejects appending to it', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'activity-btn', goal: 'Background research' }];
    h.port.resolveQuotedActivity = async input => input.replyToClientId === 'activity-btn-msg'
      ? { id: 'activity-btn', goal: 'Background research', status: 'settled' }
      : undefined;
    const decideGate = deferred<void>();
    const decideStarted = deferred<void>();
    let rejectWithAppend = false;
    void rejectWithAppend;
    const decideCalls: Array<{
      candidates: string[];
      quotedId?: string;
      quotedContext?: unknown;
    }> = [];
    h.port.decide = async (_input, candidates, _signal, quotedId, quotedContext) => {
      decideCalls.push({
        candidates: candidates.map(item => item.id),
        quotedId,
        quotedContext,
      });
      decideStarted.resolve();
      await decideGate.promise;
      if (rejectWithAppend) {
        return { kind: 'append', activityId: 'activity-btn', moveInputIds: [] };
      }
      return {
        targets: [{
          new: { kind: 'question', goal: 'Explain activity-btn closeout' },
          context: { activities: ['activity-btn'], inputs: [] },
        }],
        moveInputIds: [],
      };
    };

    const closeoutStarted = deferred<void>();
    const finishCloseout = deferred<boolean>();
    let waitedForRouting = false;
    const closeoutPromise = h.duplex.dispatchCloseout(h.port.sessionId, 'activity-btn', async () => ({
      mode: 'agent',
      goal: 'Background research',
      start: async (_signal, waitForRouting) => {
        closeoutStarted.resolve();
        const result = await finishCloseout.promise;
        await waitForRouting();
        waitedForRouting = true;
        return { archived: result };
      },
    }));
    expect(await closeoutPromise).toBe('pending');
    await closeoutStarted.promise;

    const inquiryPub = h.expectPublication('quoted-inquiry');
    const inquiryStage = h.stage('quoted-inquiry');
    await h.duplex.submit({
      clientId: 'quoted-inquiry',
      text: '这个收尾进展到哪一步了？',
      replyToClientId: 'activity-btn-msg',
    }, h.port);
    await decideStarted.promise;
    expect(decideCalls[0]).toEqual({
      candidates: ['activity-btn'],
      quotedId: undefined,
      quotedContext: {
        appendableActivityIds: new Set(),
        quotedActivityId: 'activity-btn',
        quotedActivityState: 'closing',
        closingActivityId: 'activity-btn',
        closingActivities: [expect.objectContaining({ id: 'activity-btn', closeoutInProgress: true })],
      },
    });

    finishCloseout.resolve(true);
    await flushMicrotasks();
    expect(waitedForRouting).toBe(false);
    decideGate.resolve();
    await vi.waitFor(() => expect(waitedForRouting).toBe(true));

    await inquiryStage.started;
    inquiryStage.finish('独立回答：原收尾已正常归档。');
    await inquiryPub;

    const blockedStart = deferred<void>();
    const blockedFinish = deferred<boolean>();
    await h.duplex.dispatchCloseout(h.port.sessionId, 'activity-other', async () => ({
      mode: 'agent',
      goal: 'Other work',
      start: async () => {
        blockedStart.resolve();
        return { archived: await blockedFinish.promise };
      },
    }));
    await blockedStart.promise;
    h.port.decide = async () => ({ kind: 'append', activityId: 'activity-other', moveInputIds: [] });
    const failedSettlement = h.expectSettlement('bad-append');
    await h.duplex.submit({ clientId: 'bad-append', text: '误判追加', replyToClientId: 'activity-btn-msg' }, h.port);
    expect(await failedSettlement).toBe('failed');
    expect(h.bound.has('bad-append')).toBe(false);
    blockedFinish.resolve(false);
    h.duplex.abortAll();
  });

  it('drains concurrent status-query routing after closeout publication so idle archive succeeds', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'activity-race', goal: 'Concurrent closeout' }];
    h.port.resolveTarget = async () => ({ goal: 'Concurrent closeout' });
    const routingStarted = deferred<void>();
    const routingGate = deferred<void>();
    h.port.decide = async input => {
      if (input.activityRootId === 'activity-race') return append('activity-race');
      routingStarted.resolve();
      await routingGate.promise;
      return {
        targets: [{
          new: { kind: 'question', goal: 'Concurrent status inquiry' },
          context: { activities: ['activity-race'], inputs: [] },
        }],
        moveInputIds: [],
      };
    };
    const closeoutRun = h.stage('closeout-race');
    const inquiryRun = h.stage('concurrent-inquiry');
    const publishGate = deferred<void>();
    const publishOriginal = h.port.publish;
    h.port.publish = async (root, inputs, text) => {
      if (root === 'activity-race') await publishGate.promise;
      return publishOriginal(root, inputs, text);
    };
    let settledIdle: boolean | undefined;
    const closeoutSettled = deferred<void>();
    h.port.afterPublishSettle = async (root, _inputs, _result, _delegated, idle) => {
      if (root === 'activity-race') {
        settledIdle = idle();
        closeoutSettled.resolve();
        return { archived: settledIdle };
      }
      return undefined;
    };

    await h.duplex.submit({ clientId: 'closeout-race', text: '收尾并归档', activityRootId: 'activity-race' }, h.port);
    (await closeoutRun.started).promoteControl();
    closeoutRun.finish('收尾完成');
    await h.duplex.submit({ clientId: 'concurrent-inquiry', text: '收尾卡在哪？' }, h.port);
    await routingStarted.promise;
    publishGate.resolve();
    await flushMicrotasks();
    routingGate.resolve();
    await closeoutSettled.promise;
    expect(settledIdle).toBe(true);
    await inquiryRun.started;
    inquiryRun.finish('独立回复完成');
    h.duplex.abortAll();
  });
});

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

it.each([
  { rejected: ['stale', 'foreign'], expected: ['A', 'B'] },
  { rejected: ['stale', 'foreign', 'A', 'B'], expected: [] },
])('executes only confirmed shared targets when binding rejects $rejected', async ({ rejected, expected }) => {
  const ids = ['stale', 'A', 'B', 'foreign'];
  const h = harness(new Map([['shared', { targets: ids.map(activityId => ({ activityId })), moveInputIds: [] }]]));
  h.port.restoreActivities = async () => ids.slice(0, 3).map(id => ({ id, goal: id }));
  const bind = vi.fn<AgentBotDuplexPorts['bind']>(async (_input, _rootId, targets) =>
    targets?.filter(target => !rejected.includes(target.rootId)));
  h.port.bind = bind;
  const run = vi.fn(h.port.run);
  h.port.run = run;
  const input = { clientId: 'shared', text: '这几个都按新方案调整' };
  await h.duplex.submit(input, h.port);
  await vi.waitFor(() => expect(bind).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(expected.length));
  expect(bind.mock.calls[0]?.[3]).toEqual(new Map([['stale', 'available'], ['A', 'available'], ['B', 'available']]));
  expect(run.mock.calls.map(([batch]) => [batch.rootId, batch.inputs[0]?.text])).toEqual(
    expected.map(id => [id, input.text]));
  h.duplex.abortAll();
});

it('keeps the shared cancellation intent for each eligible selected activity', async () => {
  const h = harness(new Map([['shared-cancel', {
    targets: [{ activityId: 'A', intent: 'cancel' }, { activityId: 'B', intent: 'cancel' }],
    moveInputIds: [],
  }]]));
  h.port.restoreActivities = async () => [{ id: 'A', goal: 'Invoices' }, { id: 'B', goal: 'Meeting notes' }];
  const run = vi.fn(h.port.run);
  h.port.run = run;
  await h.duplex.submit({ clientId: 'shared-cancel', text: '取消这几个活动' }, h.port);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(run.mock.calls.map(([batch]) => [batch.rootId, batch.cancelIntent])).toEqual([['A', true], ['B', true]]);
  h.duplex.abortAll();
});

it.each(['all', 'each'] as const)('checks every action scope after binding a multi-activity operation (%s)', async scope => {
  const h = harness(new Map([['group-cancel', {
    targets: [{ activityId: 'A', intent: 'cancel', groupScope: scope }, { activityId: 'B', intent: 'cancel', groupScope: scope }],
    moveInputIds: [],
  }]]));
  h.port.restoreActivities = async () => [{ id: 'A', goal: '采购' }, { id: 'B', goal: '运输' }];
  h.port.authorize = async (_input, actions) => actions.map(({ id, action }) => ({
    id, action, retain: false, scope,
  }));
  h.port.current = async (_input, grant) => grant.id === 'A';
  const handled: string[] = [];
  const stoppedAt: string[] = [];
  h.port.run = async batch => {
    handled.push(batch.rootId);
    return 'checked';
  };
  h.port.settle = async (_input, root, state) => { stoppedAt.push(root + ':' + state); };
  await h.duplex.submit({ clientId: 'group-cancel', text: '取消采购和运输活动' }, h.port);
  await vi.waitFor(() => expect(stoppedAt).toHaveLength(2));
  expect(handled).toEqual(scope === 'all' ? [] : ['A']);
  expect(stoppedAt.sort()).toEqual([scope === 'all' ? 'A:failed' : 'A:completed', 'B:failed']);
  h.duplex.abortAll();
});

it('reports a failed execution on a pinned turn without publishing the provisional result', async () => {
  const h = harness(new Map());
  const item = { clientId: 'op', text: '符合条件就收尾', activityRootId: 'A' };
  h.port.resolveTarget = async () => ({ goal: '采购' });
  h.port.decide = async () => append('A');
  h.port.run = async () => { throw new Error('Execution failed'); };
  h.port.notice = vi.fn(async () => {});
  const outcome = h.expectSettlement(item.clientId);
  await h.duplex.submit(item, h.port);
  expect(await outcome).toBe('failed');
  expect(h.port.notice).toHaveBeenCalledWith(item, { issue: 'delivery' });
  expect(h.timeline).toEqual(['user:op']);
  h.duplex.abortAll();
});

it('records a sanitized failure reason for failed activity turns', async () => {
  const h = harness(new Map());
  const item = { clientId: 'broken', text: 'Run', activityRootId: 'A' };
  h.port.resolveTarget = async () => ({ goal: 'A' });
  h.port.decide = async () => append('A');
  h.port.run = async () => {
    throw new Error('LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable token=secret-value sk-abcdef1234567');
  };
  const settle = vi.fn(h.port.settle);
  h.port.settle = settle;
  const outcome = h.expectSettlement(item.clientId);
  await h.duplex.submit(item, h.port);
  expect(await outcome).toBe('failed');
  const call = settle.mock.calls[0] as unknown[];
  expect(call.slice(0, 4)).toEqual([expect.objectContaining({ clientId: 'broken' }), 'A', 'failed', false]);
  const reason = call[5] as string;
  expect(reason).toContain('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  expect(reason).not.toContain('secret-value');
  expect(reason).not.toContain('sk-abcdef');
  h.duplex.abortAll();
});

it('checks the entire group before committing any cancellation and then dispatches all members', async () => {
  const h = harness(new Map([['both', {
    targets: [{ activityId: 'A', intent: 'cancel' }, { activityId: 'B', intent: 'cancel' }], moveInputIds: [],
  }]]));
  h.port.restoreActivities = async () => [{ id: 'A', goal: '采购' }, { id: 'B', goal: '运输' }];
  h.port.authorize = async (_input, actions) => actions.map(({ id, action }) => ({
    id, action, retain: false, scope: 'all',
  }));
  const started = deferred<boolean>();
  const last = deferred<boolean>();
  h.port.current = async (_input, grant) => {
    if (grant.id === 'A') return true;
    started.resolve(true);
    return last.promise;
  };
  const run = vi.spyOn(h.port, 'run');
  const done = vi.spyOn(h.port, 'settle');
  await h.send('both');
  await started.promise;
  expect(run).not.toHaveBeenCalled();
  last.resolve(true);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(2));
  expect(run.mock.calls.map(([batch]) => [batch.rootId, batch.cancelIntent])).toEqual([['A', true], ['B', true]]);
  h.duplex.abortAll();
});

it('restores only a closeout whose saved handoff the host can verify', async () => {
  const h = harness(new Map());
  const input = { clientId: 'finish', text: '收尾', activityRootId: 'A' };
  const grant = { id: 'A', action: 'closeout' as const, scope: 'each' as const, revision: 'unchanged', retain: false };
  h.port.restoreActivities = async () => [{ id: 'A', goal: '采购' }];
  h.port.restorePending = async () => [{ input, targets: [{ rootId: 'A', intent: 'closeout', state: 'running' }] }];
  h.port.restoreCloseout = vi.fn(async () => grant);
  h.port.current = vi.fn(async () => true);
  const run = h.stage('finish');
  const publication = h.expectPublication('finish');

  await h.duplex.submit(undefined, h.port, true);
  expect(await run.started).toMatchObject({ rootId: 'A', closeoutIntent: 'closeout', grant });
  expect(h.port.restoreCloseout).toHaveBeenCalledExactlyOnceWith(input, 'A');
  run.finish('Reviewed cleanup');
  await publication;
  h.duplex.abortAll();
});

it.each(['each', 'all'] as const)('does not reissue a saved %s group authorization after a restart', async groupScope => {
  const h = harness(new Map());
  h.port.restoreActivities = async () => [{ id: 'A', goal: '采购' }, { id: 'B', goal: '运输' }];
  h.port.restorePending = async () => [{ input: { clientId: 'old', text: '都收尾吧' },
    targets: ['A', 'B'].map(rootId => ({ rootId, intent: 'closeout' as const, groupScope, state: 'running' as const })) }];
  const run = vi.spyOn(h.port, 'run');
  const done = vi.spyOn(h.port, 'settle');
  await h.duplex.submit(undefined, h.port, true);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(2));
  expect(done.mock.calls.map(([, root, result]) => [root, result])).toEqual([['A', 'failed'], ['B', 'failed']]);
  expect(run).not.toHaveBeenCalled();
  h.duplex.abortAll();
});


describe('host-handled lifecycle runs', () => {
  it('routes a pinned lifecycle command through the classifier and skips duplicate duplex publication', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'A', goal: 'A' }];
    h.port.resolveTarget = async () => ({ goal: 'A' });
    const decide = vi.fn(async input => {
      expect(input.activityRootId).toBe('A');
      return { targets: [{ activityId: 'A', intent: 'closeout' as const, mode: 'now' as const }], moveInputIds: [] };
    });
    h.port.decide = decide;
    const run = vi.fn<AgentBotDuplexPorts['run']>(async batch => {
      expect(batch.closeoutIntent).toBe('closeout');
      return { publicationHandled: true, outcome: 'completed', archived: true, conclusion: '已收尾并归档' };
    });
    h.port.run = run;
    const publish = vi.fn(h.port.publish);
    h.port.publish = publish;
    const settled = h.expectSettlement('cmd');
    await h.duplex.submit({ clientId: 'cmd', text: '把这个活动收尾、归档', activityRootId: 'A' }, h.port);
    await expect(settled).resolves.toBe('completed');
    expect(decide).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    expect(h.timeline).toEqual(['user:cmd']);
    expect(await h.duplex.changeArchive(h.port.sessionId, 'A', true, async () => 'ok', true)).toBe('ok');
    h.duplex.abortAll();
  });

  it('handles a direct main-chat combined closeout and archive request without a second publication', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'A', goal: 'A' }];
    const decide = vi.fn(async () => ({
      targets: [{ activityId: 'A', intent: 'closeout' as const, mode: 'now' as const }], moveInputIds: [],
    }));
    h.port.decide = decide;
    const run = vi.fn<AgentBotDuplexPorts['run']>(async batch => {
      expect(batch.rootId).toBe('A');
      expect(batch.closeoutIntent).toBe('closeout');
      expect(batch.inputs.map(input => input.text)).toEqual(['收尾、归档']);
      return { publicationHandled: true, outcome: 'completed', archived: true, conclusion: '已收尾并归档' };
    });
    h.port.run = run;
    const publish = vi.fn(h.port.publish);
    h.port.publish = publish;
    const settled = h.expectSettlement('direct');
    await h.duplex.submit({ clientId: 'direct', text: '收尾、归档' }, h.port);
    await expect(settled).resolves.toBe('completed');
    expect(decide).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    h.duplex.abortAll();
  });

  it('settles a handled lifecycle failure honestly without publishing a second receipt', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'A', goal: 'A' }];
    h.port.resolveTarget = async () => ({ goal: 'A' });
    h.port.decide = async () => ({ targets: [{ activityId: 'A', intent: 'closeout' as const, mode: 'now' as const }], moveInputIds: [] });
    h.port.run = async () => ({
      publicationHandled: true, outcome: 'failed', archived: false, failureReason: 'busy', conclusion: '',
    });
    const publish = vi.fn(h.port.publish);
    h.port.publish = publish;
    const settle = vi.spyOn(h.port, 'settle');
    const settled = h.expectSettlement('cmd');
    await h.duplex.submit({ clientId: 'cmd', text: '把这个活动收尾、归档', activityRootId: 'A' }, h.port);
    await expect(settled).resolves.toBe('failed');
    expect(publish).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'cmd' }), 'A', 'failed', false, undefined, 'busy');
    h.duplex.abortAll();
  });

  it('does not leak a hardcoded English failure reason when a handled closeout fails without one', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'A', goal: 'A' }];
    h.port.resolveTarget = async () => ({ goal: 'A' });
    h.port.decide = async () => ({ targets: [{ activityId: 'A', intent: 'closeout_only' as const, mode: 'now' as const }], moveInputIds: [] });
    h.port.run = async () => ({
      publicationHandled: true, outcome: 'failed', archived: false, conclusion: '',
    });
    const settle = vi.spyOn(h.port, 'settle');
    const settled = h.expectSettlement('cmd-no-reason');
    await h.duplex.submit({ clientId: 'cmd-no-reason', text: '收尾', activityRootId: 'A' }, h.port);
    await expect(settled).resolves.toBe('failed');
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'cmd-no-reason' }), 'A', 'failed', false);
    h.duplex.abortAll();
  });

  it('merges a duplicate lifecycle command that arrives while the first is running', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'A', goal: 'A' }];
    h.port.resolveTarget = async () => ({ goal: 'A' });
    h.port.decide = async () => ({ targets: [{ activityId: 'A', intent: 'closeout' as const, mode: 'now' as const }], moveInputIds: [] });
    const running = deferred<any>();
    const run = vi.fn(async (batch: AgentBotDuplexRun) => {
      batch.markToolStarted();
      return running.promise;
    });
    h.port.run = run as AgentBotDuplexPorts['run'];
    const duplicateNotice = vi.fn(async () => {});
    h.port.duplicateLifecycleNotice = duplicateNotice;
    const firstDone = h.expectSettlement('first');
    const duplicateDone = h.expectSettlement('dup');
    await h.duplex.submit({ clientId: 'first', text: '收尾并归档', activityRootId: 'A' }, h.port);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await h.duplex.submit({ clientId: 'dup', text: '收尾并归档', activityRootId: 'A' }, h.port);
    expect(await duplicateDone).toBe('completed');
    expect(duplicateNotice).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'dup' }), 'A');
    expect(run).toHaveBeenCalledOnce();
    running.resolve({ publicationHandled: true, outcome: 'completed', archived: true, conclusion: '已收尾并归档' });
    expect(await firstDone).toBe('completed');
    expect(h.timeline).toEqual(['user:first', 'user:dup']);
    h.duplex.abortAll();
  });

  it('rejects a normal supplement while a lifecycle command is closing the activity', async () => {
    const h = harness(new Map());
    h.port.restoreActivities = async () => [{ id: 'A', goal: 'A' }];
    h.port.resolveTarget = async () => ({ goal: 'A' });
    h.port.decide = async input => input.clientId === 'first'
      ? { targets: [{ activityId: 'A', intent: 'closeout' as const, mode: 'now' as const }], moveInputIds: [] }
      : append('A');
    const running = deferred<any>();
    const run = vi.fn(async (batch: AgentBotDuplexRun) => {
      batch.markToolStarted();
      return running.promise;
    });
    h.port.run = run as AgentBotDuplexPorts['run'];
    const notice = vi.fn(async () => {});
    h.port.notice = notice;
    const firstDone = h.expectSettlement('first');
    const lateDone = h.expectSettlement('late');
    await h.duplex.submit({ clientId: 'first', text: '收尾并归档', activityRootId: 'A' }, h.port);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await h.duplex.submit({ clientId: 'late', text: '补充一点', activityRootId: 'A' }, h.port);
    expect(await lateDone).toBe('failed');
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'late' }), expect.objectContaining({ issue: 'scope' }));
    expect(run).toHaveBeenCalledOnce();
    running.resolve({ publicationHandled: true, outcome: 'completed', archived: true, conclusion: '已收尾并归档' });
    expect(await firstDone).toBe('completed');
    h.duplex.abortAll();
  });
});


it('answers each amendment once and rejects an obsolete decision even when the model ignores cancellation', async () => {
  const h = harness(new Map());
  const began = deferred<void>();
  const stale = deferred<Route[]>();
  const sent = h.stage('a');
  const replies: string[] = [];
  const inputs: string[][] = [];
  const observations: number[] = [];
  h.port.observeAnswer = metrics => {
    expect(Object.keys(metrics).sort()).toEqual(['answerMs', 'beginMs', 'candidatesMs', 'publishMs', 'queueMs', 'readyMs', 'restoreMs', 'totalMs']);
    expect(Object.values(metrics).every(value => Number.isFinite(value) && value >= 0)).toBe(true);
    observations.push(metrics.totalMs);
  };
  h.port.answer = async ([input], pending) => {
    inputs.push(pending.map(item => item.reply));
    return { reply: 'answer ' + input.clientId, needsDecision: input.clientId !== 'chat' };
  };
  h.port.notice = async (_, notice) => { replies.push(notice.reply!); };
  h.port.skip = vi.fn(async () => {});
  h.port.decideBatch = vi.fn<NonNullable<AgentBotDuplexPorts['decideBatch']>>(async (requests, answers) => {
    if (requests.length === 1) {
      began.resolve();
      return stale.promise;
    }
    expect(answers).toEqual(['answer a', 'answer b', 'answer c']);
    return [{ targets: [{ new: { kind: 'question' as const, goal: 'latest' }, instruction: 'report only' }], moveInputIds: [] },
      { targets: [], moveInputIds: [] }, { targets: [], moveInputIds: [] }];
  });
  await h.send('a');
  await began.promise;
  expect(replies).toEqual(['answer a']);
  await h.send('b');
  await h.send('chat');
  await h.send('c');
  stale.resolve([{ kind: 'question', goal: 'old' }]);
  const batch = await sent.started;
  expect(batch.goal).toBe('latest');
  expect(batch.inputs[0]?.part).toBe('report only');
  expect(inputs).toEqual([[], ['answer a'], ['answer a', 'answer b'], ['answer a', 'answer b']]);
  expect(observations).toHaveLength(4);
  expect(replies).toEqual(['answer a', 'answer b', 'answer chat', 'answer c']);
  expect(h.port.decideBatch).toHaveBeenCalledTimes(2);
  expect([...h.bound.keys()]).toEqual(['a']);
  sent.finish('done');
});

it('keeps a retracted dispatch unsent and does not schedule a decision for ordinary chat', async () => {
  const h = harness(new Map());
  const done = deferred<void>();
  const skipped: string[] = [];
  h.port.answer = async ([input]) => ({ reply: input.text, needsDecision: input.clientId !== 'chat' });
  h.port.notice = async () => {};
  h.port.skip = async input => {
    skipped.push(input.clientId);
    if (skipped.length === 3) done.resolve();
  };
  const ready = deferred<void>();
  h.barrier(ready.promise);
  h.port.decideBatch = vi.fn<NonNullable<AgentBotDuplexPorts['decideBatch']>>(async requests => requests.map(() => ({ targets: [], moveInputIds: [] })));
  await h.send('first');
  await h.send('cancel');
  await h.send('chat');
  ready.resolve();
  await done.promise;
  expect(h.port.decideBatch).toHaveBeenCalledTimes(1);
  expect(h.bound.size).toBe(0);
});

it('uses an already started task as context for the next decision without replaying its original input', async () => {
  const h = harness(new Map());
  const first = h.stage('a');
  const follow = h.stage('b');
  h.port.answer = async ([input, activities]) => {
    if (input.clientId === 'b') expect(activities).toContainEqual(expect.objectContaining({ id: 'a' }));
    return { reply: input.text, needsDecision: true };
  };
  h.port.notice = async () => {};
  h.port.decideBatch = vi.fn<NonNullable<AgentBotDuplexPorts['decideBatch']>>(async requests => requests.map(([input]): Route => input.clientId === 'a'
    ? { kind: 'question', goal: 'check' } : { kind: 'append', activityId: 'a', moveInputIds: [] }));
  await h.send('a');
  (await first.started).markToolStarted();
  await h.send('b');
  await vi.waitFor(() => expect(h.bound.get('b')).toBe('a'));
  first.finish('checked');
  expect((await follow.started).inputs.map(item => item.clientId)).toEqual(['b']);
  follow.finish('done');
});

it('checks for a new input queued during admission before committing a dispatch', async () => {
  const h = harness(new Map());
  const selected = deferred<void>();
  const release = deferred<void>();
  const admitting = deferred<void>();
  const accepted = deferred<void>();
  const finish = deferred<void>();
  const receive = h.port.receive;
  h.port.receive = async input => {
    if (input.clientId === 'b') {
      admitting.resolve();
      await accepted.promise;
    }
    return receive(input);
  };
  h.port.answer = async ([input]) => ({ reply: input.text, needsDecision: true });
  h.port.notice = async () => {};
  h.port.skip = async input => { if (input.clientId === 'b') finish.resolve(); };
  h.port.decideBatch = async requests => {
    if (requests.length > 1) return requests.map(() => ({ targets: [], moveInputIds: [] }));
    selected.resolve();
    await release.promise;
    return [{ kind: 'question', goal: 'must not start' }];
  };
  await h.send('a');
  await selected.promise;
  const second = h.send('b');
  await admitting.promise;
  release.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  accepted.resolve();
  await second;
  await finish.promise;
  expect(h.bound.size).toBe(0);
});
