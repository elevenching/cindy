import { describe, expect, it } from 'vitest';
import {
  buildAgentBotActivityCloseoutEnvelope,
  buildAgentBotActivityTurnEnvelope,
  deriveActivityLifecycleStatus,
  projectPhaseToSummaryState,
  selectNewDuplexProjectInputIds,
  classifyActivityLanePublish,
  isDirectAgentBotHandoff, readAgentBotRelayReply,
} from '../agentBotActivityPolicy.js';

describe('agentBotActivityPolicy', () => {
  it('maps project phases and derives non-quantitative activity lifecycle status', () => {
    expect(projectPhaseToSummaryState('queued')).toBe('running');
    expect(projectPhaseToSummaryState('working')).toBe('running');
    expect(projectPhaseToSummaryState('verifying')).toBe('running');
    expect(projectPhaseToSummaryState('retrying')).toBe('running');
    expect(projectPhaseToSummaryState('reviewing')).toBe('running');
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
    })).toBe('settled');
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

  it('selects only current unclaimed running inputs for a newly dispatched project', () => {
    const selected = selectNewDuplexProjectInputIds({
      goals: [
        { id: 'm1', state: 'completed' },
        { id: 'm2', state: 'running' },
        { id: 'm3', state: 'running' },
        { id: 'm4', state: 'running' },
      ],
      sourceId: 'm4',
      admittedInputIds: new Set(['m1', 'm2', 'm3', 'm4']),
      claimedByProjects: new Set(['m1', 'm2']),
    });
    expect(selected).toEqual(['m3', 'm4']);
  });

  it('keeps routine delegated replies in the activity and allows explicit owner-facing updates', () => {
    const waiting = { text: 'Checking the second case.', hasUnreviewedExecution: true, hasDelegatedInputs: true };
    expect(classifyActivityLanePublish(waiting)).toEqual({
      shouldPublish: false, messageKind: 'chat', keepDelegated: true,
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
  const prompt = buildAgentBotActivityCloseoutEnvelope({ trigger: 'button', projects: [] });
  expect(prompt).toContain('including retries and abandoned attempts');
  expect(prompt).toContain('simulator instances, browser tabs or profiles');
  expect(prompt).toContain('actual resource owners');
  expect(prompt).toContain('use continue on the original execution');
  expect(prompt).toContain('unclear ownership, unmerged work');
  expect(prompt).toContain('Do not attempt to stop your own runtime');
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

it('suppresses the entire relay if the model prefixes its silence signal with progress text', () => {
  expect(readAgentBotRelayReply('我会核对原活动记录。[SILENT]')).toBe('');
  expect(readAgentBotRelayReply(' [silent] ')).toBe('');
  expect(readAgentBotRelayReply(' 价格复核完成 ')).toBe('价格复核完成');
});
