import { describe, expect, it } from 'vitest';
import {
  buildAgentBotActivityCloseoutEnvelope,
  buildAgentBotActivityTurnEnvelope,
  deriveActivityLifecycleStatus,
  projectPhaseToSummaryState,
  selectNewDuplexProjectInputIds, agentBotExecutionRequest,
  classifyActivityLanePublish, resolveAgentBotReply,
  isDirectAgentBotHandoff, readAgentBotRelayReply,
} from '../agentBotActivityPolicy.js';

describe('agentBotActivityPolicy', () => {
  it('maps project phases and derives non-quantitative activity lifecycle status', () => {
    expect(projectPhaseToSummaryState('queued')).toBe('running');
    expect(projectPhaseToSummaryState('working')).toBe('running');
    expect(projectPhaseToSummaryState('verifying')).toBe('running');
    expect(projectPhaseToSummaryState('retrying')).toBe('running');
    expect(projectPhaseToSummaryState('reviewing')).toBe('waiting');
    const review = { state: 'waiting', awaiting: 'review' } as const;
    const idle = { running: false, hasPendingInputs: false, hasConclusion: true };
    expect(deriveActivityLifecycleStatus({ ...idle, projects: [review] })).toBe('waiting');
    expect(deriveActivityLifecycleStatus({ ...idle, projects: [review, { state: 'running' }] })).toBe('in_progress');
    expect(projectPhaseToSummaryState('waiting')).toBe('waiting');
    expect(projectPhaseToSummaryState('completed')).toBe('completed');
    expect(projectPhaseToSummaryState('failed')).toBe('failed');

    expect(deriveActivityLifecycleStatus({
      running: false, hasPendingInputs: false, hasConclusion: true, laneWaiting: true,
    })).toBe('waiting');
    expect(deriveActivityLifecycleStatus({
      running: false, hasPendingInputs: false, hasConclusion: true, projects: [{ state: 'waiting' }],
    })).toBe('waiting');
    expect(deriveActivityLifecycleStatus({
      running: true, hasPendingInputs: false, hasConclusion: true,
    })).toBe('in_progress');
    expect(deriveActivityLifecycleStatus({
      running: false, hasPendingInputs: false, hasConclusion: true, lastOutcome: 'failed',
    })).toBe('failed');
    expect(deriveActivityLifecycleStatus({
      running: false, hasPendingInputs: false, hasConclusion: false, lastOutcome: 'failed',
    })).toBe('failed');
    expect(deriveActivityLifecycleStatus({
      running: false, hasPendingInputs: false, hasConclusion: false, projects: [{ state: 'failed' }],
    })).toBe('failed');
  });

  it('builds initial and follow-up turn envelopes with explicit pointer & non-quantitative policy', () => {
    const initial = buildAgentBotActivityTurnEnvelope({
      isInitialTurn: true,
      explicitPointer: null,
      projects: [],
      ownerText: 'Investigate retry logs',
    });
    expect(initial).toContain('Activity execution protocol:');
    expect(initial).toContain('official `hand-off` skill');
    expect(initial).toContain('account buddy handoff rules');
    expect(initial).toContain('never split by turn count');
    expect(initial).toContain('omit `kind`');
    expect(initial).toContain('pass `project_path` only for a registered project');
    expect(initial).toContain('explicitPointer');
    expect(initial).toContain('Investigate retry logs');
    expect(initial).not.toContain('Execution handoff and session reuse:');
    expect(initial).not.toContain('On an execution checkpoint');
    expect(initial).not.toContain('Bound execution sessions');
    expect(initial).not.toMatch(/turnCount|roundCount/i);

    const followUp = buildAgentBotActivityTurnEnvelope({
      isInitialTurn: false,
      explicitPointer: 'quote',
      projects: [{
        id: 'proj-1',
        kind: 'query',
        title: 'Inspect retry config',
        projectName: 'Cindy Repo',
        projectPath: '/repo/cindy',
        phase: 'completed',
        sessionId: 'sess-1',
        workbenchUrl: null,
        revision: 4,
      }],
      background: { sessionId: 'lead', sources: [], turns: [], quote: { id: 'quote', text: 'Prior conclusion' } },
      mergedReplyInstruction: 'Merged note',
      ownerText: 'Start an independent phase',
    });
    expect(followUp).toContain('Activity execution protocol:');
    expect(followUp).toContain('"explicitPointer":"quote"');
    expect(followUp).toContain('"id":"proj-1"');
    expect(followUp).not.toContain('"kind"');
    expect(followUp).toContain('"projectName":"Cindy Repo"');
    expect(followUp).toContain('"projectPath":"/repo/cindy"');
    expect(followUp).toContain('Quoted background: {"id":"quote","text":"Prior conclusion"}');
    expect(followUp).toContain('Merged note');
    expect(followUp).toContain('Start an independent phase');
    expect(followUp).not.toMatch(/turnCount|roundCount/i);

    const compatFollowUp = buildAgentBotActivityTurnEnvelope({
      isInitialTurn: false,
      explicitPointer: null,
      projects: [{
        id: 'proj-legacy',
        title: 'Legacy item',
        phase: 'working',
        sessionId: 'sess-2',
        workbenchUrl: null,
        revision: 1,
      }],
      ownerText: 'Continue',
    });
    expect(compatFollowUp).toContain('"id":"proj-legacy"');
    expect(compatFollowUp).not.toContain('"projectPath"');

    const plainFollowUp = buildAgentBotActivityTurnEnvelope({
      isInitialTurn: false,
      explicitPointer: null,
      projects: [],
      ownerText: 'Clarify the wording',
    });
    expect(plainFollowUp).toMatch(/Clarify the wording$/);
  });

  it('carries only selected earlier requests into the execution and rejects overlapping or stale work', () => {
    const selection = {
      goals: [
        { id: 'm1', state: 'completed' },
        { id: 'm2', state: 'running' },
        { id: 'm3', state: 'running' },
        { id: 'm4', state: 'running' },
      ],
      sourceId: 'm4',
      admittedInputIds: new Set(['m1', 'm2', 'm3', 'm4']),
      claimedByProjects: new Set(['m1', 'm2']),
    };
    expect(selectNewDuplexProjectInputIds(selection)).toEqual(['m4']);
    const claim = (id: string) => selectNewDuplexProjectInputIds({ ...selection, requested: new Set([id]) });
    expect(claim('m3')).toEqual(['m3', 'm4']);
    for (const id of ['m1', 'm2', 'outside']) expect(() => claim(id)).toThrow();
    expect(() => selectNewDuplexProjectInputIds({ ...selection, sourceId: 'm3', requested: new Set(['m4']) })).toThrow();
    expect(agentBotExecutionRequest([{ id: 'm4', text: '核价', constraints: ['不得下单'] }], '限今天'))
      .toMatchObject({ message: '核价\n不得下单', context: expect.not.stringContaining('限今天') });
    expect(agentBotExecutionRequest([], '核对进展').message).toBe('核对进展');
    expect(agentBotExecutionRequest([{ id: 'file', text: '', constraints: [] }], '查看附件').authoredText).toBeUndefined();
    const ownerText = '按你推荐的方案实现并交付收尾';
    const original = '之前方案'.repeat(220) + '带简短活动名，保留轻量已接收。';
    const implementation = agentBotExecutionRequest([{ id: 'new', text: ownerText, constraints: [] }], '按约定核验',
      [{ id: 'proposal', role: 'assistant', text: original }, { id: 'proposal', role: 'assistant', text: original }]);
    expect(implementation.message).toBe(ownerText);
    expect(implementation.context.split(original)).toHaveLength(2);
    expect(implementation.context).not.toContain('按约定核验');
    const delivery = agentBotExecutionRequest([{ id: 'delivery', text: '集成到 dev，收尾交付', constraints: [] }], '');
    expect(delivery).toMatchObject({ message: '集成到 dev，收尾交付', context: expect.stringContaining('workspace that owns the work') });
    expect(implementation.context).not.toContain('proposal');
    expect(buildAgentBotActivityTurnEnvelope({ isInitialTurn: false, explicitPointer: null, projects: [],
      ownerText, afterDelivery: 'closeout' })).toContain('Review the whole requested outcome before publishing');
  });

  it('keeps routine delegated replies in the activity and allows explicit owner-facing updates', () => {
    const waiting = { text: 'Checking the second case.', hasUnreviewedExecution: true, hasDelegatedInputs: true };
    expect(classifyActivityLanePublish(waiting)).toEqual({
      shouldPublish: true, messageKind: 'chat', keepDelegated: true,
    });
    expect(classifyActivityLanePublish({ ...waiting, requestedKind: 'progress' }))
      .toMatchObject({ shouldPublish: true, messageKind: 'progress', keepDelegated: true });
    expect(classifyActivityLanePublish({ ...waiting, hasDelegatedInputs: false }))
      .toMatchObject({ shouldPublish: true, messageKind: 'chat' });
    expect(classifyActivityLanePublish({ ...waiting, requestedKind: 'delivery' })).toMatchObject({ shouldPublish: false });
    expect(classifyActivityLanePublish({ ...waiting, requestedKind: 'closeout' })).toMatchObject({ shouldPublish: false });
    expect(classifyActivityLanePublish({ ...waiting, requestedKind: 'question' }))
      .toMatchObject({ shouldPublish: true, messageKind: 'question' });
    expect(classifyActivityLanePublish({ ...waiting, requestedKind: 'attention' }))
      .toMatchObject({ shouldPublish: true, messageKind: 'attention' });
    expect(classifyActivityLanePublish({ ...waiting, silent: true })).toMatchObject({ shouldPublish: false });
    expect(classifyActivityLanePublish({ ...waiting, text: ' ' })).toMatchObject({ shouldPublish: false });
    expect(classifyActivityLanePublish({ ...waiting, hasUnreviewedExecution: false, hasDelegatedInputs: false }))
      .toEqual({ shouldPublish: true, messageKind: 'delivery', keepDelegated: false });
  });

  it('lets the activity distinguish a routine acknowledgement from a real blocker', async () => {
    const requests = [{ id: 'one', text: '核价', delegated: true }];
    const silent = resolveAgentBotReply({ requests: [{ ...requests[0]!, silent: true }], text: '收到' });
    expect(silent.ids).toEqual([]);
    const question = resolveAgentBotReply({ requests, text: '缺少资料，请补充', kind: 'question' });
    expect(question).toMatchObject({ ids: ['one'], kind: 'question', unverified: false });
    expect(resolveAgentBotReply({ requests, text: '开始执行了' })).toMatchObject({ unverified: true });
    expect(resolveAgentBotReply({ requests, text: '做完了', kind: 'delivery' }))
      .toMatchObject({ unverified: true });
  });

  it('allows partial publication without inheriting silence or dropping unmet inputs', async () => {
    const requests = [{ id: 'one', text: '本条无需回复', silent: true }, { id: 'two', text: '价格' },
      { id: 'three', text: '时效' }, { id: 'four', text: '已发', duplicate: true }];
    expect(resolveAgentBotReply({ requests, text: '价格为十元', kind: 'chat', covered: ['two'] }))
      .toMatchObject({ ids: ['two'], uncovered: ['three'] });
    expect(resolveAgentBotReply({ requests, text: '都完成了', kind: 'delivery', covered: ['foreign'] }))
      .toMatchObject({ ids: [], uncovered: ['two', 'three'], unverified: true });
  });

  it('waits silently while all executions are active even before the first progress post', () => {
    const text = '开始按当前运行版本核查';
    const request = { id: 'shared-input', text: '已经重启了，核查一下相关任务，没问题就收尾归档吧',
      delegated: true };
    const activities = [
      { ...request, activeExecutionPhases: ['working'] as const },
      { ...request, activeExecutionPhases: ['verifying', 'queued'] as const },
    ];
    for (const activity of activities) {
      expect(resolveAgentBotReply({ requests: [activity], text })).toMatchObject({
        ids: [], uncovered: [], unverified: false,
      });
    }
    for (const [i, update] of ['主聊回跳初查中', '标签换位初查中'].entries()) {
      const requests = [activities[i]!];
      expect(resolveAgentBotReply({ requests, text: update })).toEqual({
        ids: [], uncovered: [], kind: 'chat', unverified: false,
      });
      for (const kind of ['progress', 'chat', 'attention', 'question'] as const) {
        expect(resolveAgentBotReply({ requests, text: update, kind }))
          .toEqual({ ids: ['shared-input'], uncovered: [], kind, unverified: false });
      }
    }
  });

  it('keeps verification and explicit messages for delegated activities', () => {
    const request = { id: 'one', text: '核查并交付', delegated: true,
      activeExecutionPhases: ['working'] as const };
    const requests = [request];
    for (const kind of ['attention', 'question'] as const) {
      expect(resolveAgentBotReply({ requests, text: '缺少验收资料', kind }))
        .toMatchObject({ ids: ['one'], kind, unverified: false });
    }
    expect(resolveAgentBotReply({ requests, text: '已交付', kind: 'delivery' }))
      .toMatchObject({ unverified: true });
    expect(resolveAgentBotReply({ requests, text: '已交付', covered: ['one'] }))
      .toMatchObject({ unverified: true });
    for (const phase of ['waiting', 'failed', 'retrying', 'reviewing', 'completed'] as const) {
      expect(resolveAgentBotReply({ requests: [{ ...request, activeExecutionPhases: ['working', phase] }], text: '还在处理' }))
        .toMatchObject({ unverified: true });
    }
    expect(resolveAgentBotReply({ requests: [{ ...request, activeExecutionPhases: [] }], text: '还在处理' }))
      .toMatchObject({ unverified: true });
    expect(resolveAgentBotReply({ requests: [request, { id: 'new', text: '再核对另一项' }], text: '还在处理' }))
      .toMatchObject({ uncovered: ['new'], unverified: true });
    expect(resolveAgentBotReply({ requests: [{ ...request, delegated: false }], text: '已核验并交付', kind: 'delivery' }))
      .toMatchObject({ ids: ['one'], kind: 'delivery', unverified: false });
  });

  it('lets a verified result complete its own confirmation without a second ordinary reply', () => {
    const request = { id: 'confirm', text: '用已有证据做最终交付', formalDeliveryPosted: true };
    const text = '我会核对原执行会话的证据，只发布一次复核结果。';
    expect(resolveAgentBotReply({ requests: [request], text })).toMatchObject({ ids: [], unverified: false });
    expect(resolveAgentBotReply({ requests: [request], text, kind: 'delivery' }))
      .toMatchObject({ ids: [], unverified: false });
    for (const kind of ['question', 'attention'] as const) {
      expect(resolveAgentBotReply({ requests: [request], text: '请确认新增验收条件', kind }))
        .toMatchObject({ ids: ['confirm'], unverified: false, kind });
    }
    expect(resolveAgentBotReply({ requests: [request, { id: 'new', text: '再核验另一项' }], text }))
      .toMatchObject({ ids: ['new'], uncovered: [], unverified: false });
  });

  it('renders read-only source activity snapshots even when no prior turn is attached', () => {
    const envelope = buildAgentBotActivityTurnEnvelope({
      isInitialTurn: true,
      explicitPointer: null,
      projects: [],
      background: {
        sessionId: 'lead',
        goal: 'Inspect closing activity status',
        sources: [{
          rootId: 'closing-root',
          sessionId: 'lane-closing',
          title: 'Multi-agent dispatcher',
          state: 'running',
          archived: false,
          closeoutInProgress: true,
          closeout: {
            phase: 'pending',
            mode: 'agent',
            failure: 'changed',
            items: [{ sessionId: 'exec-1', title: 'Research task', state: 'pending', reason: 'busy' }],
          },
          executions: [{
            id: 'exec-act-1',
            title: 'Research task',
            phase: 'retrying',
            progress: 'Inspecting log',
            sessionId: 'exec-1',
            projectName: 'cindy',
            workbenchUrl: null,
          }],
        }],
        turns: [],
      },
      ownerText: '查一下，这个收尾到底在收什么？',
    });
    expect(envelope).toContain('Source activity snapshots are read-only context.');
    expect(envelope).toContain('get_task_digest, get_chat_history, list_session_queue');
    expect(envelope).toContain('Source activity: ');
    expect(envelope).toContain('"rootId":"closing-root"');
    expect(envelope).toContain('"closeoutInProgress":true');
    expect(envelope).toContain('"failure":"changed"');
    expect(envelope).toContain('"phase":"retrying"');
  });
});


it('asks the activity to verify owned non-deliverables before handing runtime release back to the host', () => {
  const prompt = buildAgentBotActivityCloseoutEnvelope({ trigger: 'button', activitySessionId: 'own-lane', projects: [] });
  expect(prompt).toContain('"activitySessionId":"own-lane"');
  expect(prompt).toContain('Cindy checks ownership, recycles eligible registered temporary files');
  expect(prompt).toContain('including retries and abandoned attempts');
  expect(prompt).toContain('simulator instances, browser tabs or profiles');
  expect(prompt).toContain('actual resource owners');
  expect(prompt).toContain('use continue on the original execution');
  expect(prompt).toContain('unclear ownership, unmerged work');
  expect(prompt).toContain('Do not attempt to stop your own runtime');
});

it('carries selected condition evidence into the closeout Agent without suggesting an unavailable post tool', () => {
  const prompt = buildAgentBotActivityCloseoutEnvelope({
    trigger: 'chat', projects: [], ownerText: '验收通过后收尾',
    background: { sessionId: 'lead', turns: [], sources: [], quote: { id: 'proof', text: '已通过验收' } },
  });
  expect(prompt).toContain('已通过验收');
  expect(prompt).toContain('Before changing anything, verify any condition');
  expect(prompt).toContain('Continue one execution per turn');
  expect(prompt).not.toContain('Use buddy_activity post');
});

it('tells lifecycle cleanup to ignore unfinished work, keep protected files and leave archival to the host', () => {
  const prompt = buildAgentBotActivityCloseoutEnvelope({
    trigger: 'chat', projects: [], ownerText: '把这个活动收尾、归档', lifecycleArchive: true,
  });
  expect(prompt).toContain('explicit lifecycle command');
  expect(prompt).toContain('remaining work is already stopped and will be ignored');
  expect(prompt).toContain('Lifecycle command override');
  expect(prompt).toContain('do not wait for it or ask the owner about retaining work');
  expect(prompt).toContain('Preserve deliverables and any dirty, unmerged, protected or unregistered files');
  expect(prompt).toContain('"lifecycleArchive":true');
  expect(prompt).toContain('The host will archive the activity, retain history and send the single final receipt.');
  expect(prompt).toContain('User closeout request:\n把这个活动收尾、归档');
});

it('uses the unified closeout skill for the 24-hour idle goal review and asks for an explicit goal decision', () => {
  const prompt = buildAgentBotActivityCloseoutEnvelope({
    trigger: 'idle', projects: [], idleReview: true,
  });
  expect(prompt).toContain('Review this Agent Bot activity after 24 hours of inactivity');
  expect(prompt).toContain('goal_status=completed');
  expect(prompt).toContain('goal_status=incomplete');
  expect(prompt).toContain('24-hour idle goal review');
  expect(prompt).toContain('"idleReview":true');
  expect(prompt).toContain('The activity has been idle for 24 hours.');
  expect(prompt).not.toContain('The user clicked Finish Activity in the UI.');
});

it('tells a coordinated closeout activity to return its verified outcome to the coordinator', () => {
  const prompt = buildAgentBotActivityCloseoutEnvelope({
    trigger: 'button', projects: [], coordinatedBy: { coordinatorTitle: '盘点归档', instruction: '先处理纯聊天的活动' },
  });
  expect(prompt).toContain('as a coordinated sub-task');
  expect(prompt).toContain('without publishing separate updates to the main chat');
  expect(prompt).toContain('"coordinatedBy":{"coordinatorTitle":"盘点归档","instruction":"先处理纯聊天的活动"}');
  expect(prompt).toContain('Coordinator instruction:\n先处理纯聊天的活动');
  expect(prompt).toContain('The coordinating activity requested verified closeout of this activity.');
  expect(prompt).not.toContain('The user clicked Finish Activity in the UI.');
  expect(buildAgentBotActivityCloseoutEnvelope({ trigger: 'button', projects: [] }))
    .toContain('The user clicked Finish Activity in the UI.');
});

it('gives a discussion speaker a distinct first round without assigning the summary or peer delivery', () => {
  const input = { isInitialTurn: true, explicitPointer: null, projects: [], ownerText: '从两个视角判断并汇总' };
  const initial = buildAgentBotActivityTurnEnvelope({ ...input, perspective: '时效' });
  expect(initial).toContain('independent judgment from this perspective: "时效"');
  expect(initial).toContain('Cindy collects the replies');
  expect(initial.endsWith(input.ownerText)).toBe(true);
  expect(buildAgentBotActivityTurnEnvelope(input)).not.toContain('First discussion round');
});

it('keeps same-chat feedback on host receipts without blocking execution sessions or unrelated conversations', () => {
  const source = { role: 'thread', routeKey: 'agent-bot-activity:chat:buy' };
  expect(isDirectAgentBotHandoff(source, 'chat')).toBe(true);
  expect(isDirectAgentBotHandoff(source, 'lane', 'agent-bot-activity:chat:ship')).toBe(true);
  expect(isDirectAgentBotHandoff(source, 'lane', 'agent-bot-activity:chat:buy')).toBe(true);
  expect(isDirectAgentBotHandoff(source, 'lane', 'agent-bot-activity:other:ship')).toBe(false);
  expect(isDirectAgentBotHandoff(source, 'execution')).toBe(false);
  expect(isDirectAgentBotHandoff({ role: 'thread', routeKey: 'dm-thread:chat:buy' }, 'chat')).toBe(false);
  expect(isDirectAgentBotHandoff(undefined, 'chat')).toBe(false);
});

it('removes a legacy silence marker without losing accompanying content or accepting conflicting dispositions', () => {
  expect(readAgentBotRelayReply('我会核对原活动记录。[SILENT]')).toBe('我会核对原活动记录。');
  expect(readAgentBotRelayReply('{"disposition":"publish","text":"增加两天"}')).toBe('增加两天');
  expect(readAgentBotRelayReply('{"disposition":"silent"}')).toBe('');
  expect(() => readAgentBotRelayReply('')).toThrow();
  expect(() => readAgentBotRelayReply('{"disposition":"silent","text":"有变化"}')).toThrow();
  expect(readAgentBotRelayReply(' [silent] ')).toBe('');
  expect(readAgentBotRelayReply(' 价格复核完成 ')).toBe('价格复核完成');
  expect(readAgentBotRelayReply('{"disposition":"publish","text":"已复现"}', [' 已复现 '])).toBe('');
  expect(readAgentBotRelayReply('已复现，尚未修复', ['已复现'])).toBe('已复现，尚未修复');
});

it('reviews only this activity’s pending questions against the assigned slice', () => {
  const input = { isInitialTurn: false, explicitPointer: null, projects: [], ownerText: '现在重启，另一个项目先别动', part: '现在重启' };
  const message = buildAgentBotActivityTurnEnvelope({ ...input, pendingQuestions: [
    { request_id: 'restart', question: '现在重启吗？' }, { request_id: 'other', question: '要归档吗？' },
  ] });
  expect(message).toContain('manage_user_questions');
  expect(message).toContain('only the matching request_ids');
  expect(message).toContain('Keep unrelated');
  expect(message).toContain('"request_id":"restart"');
  expect(message).toContain('"request_id":"other"');
  expect(message).not.toContain('另一个项目先别动');
  expect(message.endsWith('现在重启')).toBe(true);
  expect(buildAgentBotActivityTurnEnvelope(input)).not.toContain('manage_user_questions');
});
