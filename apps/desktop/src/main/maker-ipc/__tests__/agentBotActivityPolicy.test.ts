/**
 * Unit tier. Verify the pure non-quantitative session reuse and fresh-start policy
 * helpers without mocking the Electron host runtime.
 */
import { describe, expect, it } from 'vitest';
import {
  buildAgentBotActivityTurnEnvelope,
  deriveActivityLifecycleStatus,
  isDuplexProjectReviewStillCurrent,
  projectPhaseToSummaryState,
  selectNewDuplexProjectInputIds,
  shouldSuppressActivityLanePublish,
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
    expect(initial).toContain('Explicit pointer priority');
    expect(initial).toContain('Never split by turn count');
    expect(initial).toContain('Registered-project boundary vs. direct activity handling:');
    expect(initial).toContain('kind="query" + project_path');
    expect(initial).toContain('kind="project" + project_path');
    expect(initial).toContain('never use spot-checks as a substitute for dispatching registered-project research');
    expect(initial).toContain('Investigate retry logs');
    expect(initial).not.toContain('Bound project tasks snapshot');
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
    expect(followUp).toContain('Bound project tasks & session reuse policy:');
    expect(followUp).toContain('"explicitPointer":"quote"');
    expect(followUp).toContain('"id":"proj-1"');
    expect(followUp).toContain('"kind":"query"');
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
    expect(compatFollowUp).toContain('"kind":"project"');
    expect(compatFollowUp).not.toContain('projectPath');

    const plainFollowUp = buildAgentBotActivityTurnEnvelope({
      isInitialTurn: false,
      explicitPointer: null,
      projects: [],
      ownerText: 'Clarify the wording',
    });
    expect(plainFollowUp).toBe('Clarify the wording');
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

  it('checks review currency without being blocked by prior completed or sibling project inputs', () => {
    expect(isDuplexProjectReviewStillCurrent({
      reviewGoals: [{ id: 'm2', text: 'New stage' }],
      currentGoals: [
        { id: 'm1', text: 'Done stage', state: 'completed' },
        { id: 'm2', text: 'New stage', state: 'running' },
      ],
      otherProjectInputIds: new Set(['m1']),
    })).toBe(true);

    expect(isDuplexProjectReviewStillCurrent({
      reviewGoals: [{ id: 'm2', text: 'New stage' }],
      currentGoals: [
        { id: 'm1', text: 'Done stage', state: 'completed' },
        { id: 'm2', text: 'New stage', state: 'running' },
        { id: 'm3', text: 'Unclaimed supplement', state: 'running' },
      ],
      otherProjectInputIds: new Set(['m1']),
    })).toBe(false);

    expect(isDuplexProjectReviewStillCurrent({
      reviewGoals: [{ id: 'm2', text: 'New stage' }],
      currentGoals: [
        { id: 'm1', text: 'Done stage', state: 'completed' },
        { id: 'm2', text: 'Edited stage', state: 'running' },
      ],
      otherProjectInputIds: new Set(['m1']),
    })).toBe(false);
  });

  it('suppresses activity lane publish only when an active project claims the current batch', () => {
    expect(shouldSuppressActivityLanePublish({
      rootId: 'r1',
      batchInputIds: ['m2'],
      projects: [{ rootId: 'r1', phase: 'working', inputIds: ['m2'] }],
    })).toBe(true);

    expect(shouldSuppressActivityLanePublish({
      rootId: 'r1',
      batchInputIds: ['m2'],
      projects: [
        { rootId: 'r1', phase: 'completed', conclusion: 'Done m1', inputIds: ['m1'] },
        { rootId: 'r1', phase: 'failed', inputIds: ['m2'] },
      ],
    })).toBe(false);
  });
});
