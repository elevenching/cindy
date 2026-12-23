import { expect, it } from 'vitest';
import {
  dedupeActivityIds,
  evaluatePeerActivityCloseoutCheck,
  formatPeerCoordinationSummaryPrompt,
  summarizePeerBatchResults,
  type PeerCloseoutCheckExecutionInput,
  type PeerCloseoutCheckInput,
} from '../agentBotPeerActivitiesCore.js';

const execution: PeerCloseoutCheckExecutionInput = {
  sessionId: 'execution-1',
  title: 'Delivery',
  status: 'archived',
  busy: false,
  protected: false,
  deliveryVisible: true,
  artifactsPresent: true,
  phases: ['completed'],
  projectPath: null,
  workbenchUrl: null,
  worktreeStatus: 'none',
};

const cleanInput: PeerCloseoutCheckInput = {
  isSelf: false,
  archived: false,
  canSupplement: true,
  closeoutInProgress: false,
  activityBusy: false,
  hasBlockingInputs: false,
  state: 'completed',
  hasUnresolvedCloseout: false,
  hasTemporaryContents: false,
  hasLaneToolHistory: false,
  executions: [],
};

it('dedupes trimmed identifiers and drops empty entries', () => {
  expect(dedupeActivityIds(['a', ' a ', '', 'b', 'b'])).toEqual(['a', 'b']);
});

it('routes archived, self, busy and blocked activities away from host-direct closeout', () => {
  expect(evaluatePeerActivityCloseoutCheck({ ...cleanInput, archived: true })).toMatchObject({
    recommendedPath: 'already_archived', eligibleForHostDirect: false,
  });
  expect(evaluatePeerActivityCloseoutCheck({ ...cleanInput, isSelf: true })).toMatchObject({
    recommendedPath: 'blocked', blockers: [{ code: 'self' }],
  });
  expect(evaluatePeerActivityCloseoutCheck({ ...cleanInput, activityBusy: true })).toMatchObject({
    recommendedPath: 'blocked',
  });
  expect(evaluatePeerActivityCloseoutCheck({ ...cleanInput, hasBlockingInputs: true, state: 'waiting' })).toMatchObject({
    recommendedPath: 'blocked',
    blockers: [{ code: 'pending_inputs' }, { code: 'waiting_user' }],
  });
  expect(evaluatePeerActivityCloseoutCheck({
    ...cleanInput, executions: [{ ...execution, deferReason: 'busy' }],
  })).toMatchObject({ recommendedPath: 'blocked', blockers: [{ code: 'execution_busy' }] });
  expect(evaluatePeerActivityCloseoutCheck({
    ...cleanInput, executions: [{ ...execution, protected: true }],
  })).toMatchObject({ recommendedPath: 'blocked', blockers: [{ code: 'protected_execution' }] });
});

it('accepts only verified idle protected retentions without hiding busy or missing delivery', () => {
  const retained = { ...execution, protected: true, retainedProtected: true };
  expect(evaluatePeerActivityCloseoutCheck({ ...cleanInput, executions: [retained] }).recommendedPath).toBe('host_direct');
  for (const change of [{ busy: true }, { deliveryVisible: false }, { artifactsPresent: false },
    { phases: ['working'] }, { deferReason: 'draft' as const }]) {
    expect(evaluatePeerActivityCloseoutCheck({ ...cleanInput, executions: [{ ...retained, ...change }] })
      .recommendedPath).toBe('blocked');
  }
});

it('lets the host close a clean idle activity directly', () => {
  expect(evaluatePeerActivityCloseoutCheck(cleanInput)).toEqual({
    eligibleForHostDirect: true, recommendedPath: 'host_direct', blockers: [],
    hasTemporaryContents: false, hasLaneToolHistory: false,
  });
  expect(evaluatePeerActivityCloseoutCheck({ ...cleanInput, executions: [execution] })).toMatchObject({
    recommendedPath: 'host_direct', eligibleForHostDirect: true,
  });
});

it('delegates complex but idle activities and reports the concrete complexity', () => {
  expect(evaluatePeerActivityCloseoutCheck({ ...cleanInput, hasTemporaryContents: true })).toMatchObject({
    recommendedPath: 'delegate_activity', blockers: [{ code: 'temporary_files' }],
  });
  expect(evaluatePeerActivityCloseoutCheck({ ...cleanInput, state: 'failed' })).toMatchObject({
    recommendedPath: 'delegate_activity', blockers: [{ code: 'undelivered' }],
  });
  expect(evaluatePeerActivityCloseoutCheck({
    ...cleanInput, executions: [{ ...execution, status: 'active', projectPath: '/repo', worktreeStatus: 'dirty_files' }],
  })).toMatchObject({
    recommendedPath: 'delegate_activity',
    blockers: [{ code: 'dirty_worktree' }, { code: 'project_work' }],
  });
  expect(evaluatePeerActivityCloseoutCheck({
    ...cleanInput, executions: [{ ...execution, phases: ['working'], deliveryVisible: false }],
  })).toMatchObject({ recommendedPath: 'delegate_activity', blockers: [{ code: 'undelivered' }] });
  expect(evaluatePeerActivityCloseoutCheck({ ...cleanInput, hasLaneToolHistory: true })).toMatchObject({
    recommendedPath: 'delegate_activity', blockers: [{ code: 'lane_tool_history' }],
  });
});

it('counts every batch outcome exactly once', () => {
  expect(summarizePeerBatchResults([
    { rootId: 'a', outcome: 'closed' },
    { rootId: 'b', outcome: 'answered' },
    { rootId: 'c', outcome: 'already_archived' },
    { rootId: 'd', outcome: 'already_open' },
    { rootId: 'e', outcome: 'skipped' },
    { rootId: 'f', outcome: 'blocked' },
    { rootId: 'g', outcome: 'failed' },
    { rootId: 'h', outcome: 'pending_coordination' },
  ])).toEqual({ total: 8, succeeded: 2, alreadyDone: 2, skipped: 2, failed: 1, pending: 1 });
});

it('asks for one verified summary and forbids claiming unverified outcomes', () => {
  const prompt = formatPeerCoordinationSummaryPrompt({
    userRequestText: '把这两个活动收尾归档',
    operation: 'closeout',
    results: [{ rootId: 'a', outcome: 'closed', verifiedArchived: true, currentState: 'completed' }],
    summary: { total: 1, succeeded: 1, alreadyDone: 0, skipped: 0, failed: 0, pending: 0 },
  });
  expect(prompt).toContain('Write ONE concise unified summary');
  expect(prompt).toContain('Never claim unverified completion or archival.');
  expect(prompt).toContain('"verifiedArchived":true');
});
