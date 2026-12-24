import { describe, expect, it } from 'vitest';
import type { AgentBotActivityItem } from '../../../../shared/agentBotActivities';
import {
  buildGoalDeliverySteps,
  currentGoalTask,
  extractGoalProjects,
  goalFilterBucketFor,
  goalPrimaryActionLabelKey,
  goalStatusLabelKey,
  matchesGoalBucket,
  matchesGoalFilters,
  resolveGoalPrimaryAction,
  resolveGoalStatusKind,
  UNASSIGNED_PROJECT_KEY,
} from '../agentBotGoalPresentation';

function makeGoal(overrides: Partial<AgentBotActivityItem> = {}): AgentBotActivityItem {
  return {
    rootId: 'g-1',
    title: 'Fix task count',
    updatedAt: 100,
    state: 'running',
    sessionId: null,
    canSupplement: true,
    projects: [],
    ...overrides,
  };
}

describe('agentBotGoalPresentation', () => {
  it('classifies closeout blocked goals under exception even when tasks are completed', () => {
    const blocked = makeGoal({
      state: 'completed',
      projects: [{ id: 'p-1', title: 'Fix count', phase: 'completed', sessionId: 's-1', progress: null, workbenchUrl: null, revision: 1 }],
      closeout: {
        id: 'c-1',
        updatedAt: 100,
        inputRevision: '1:1',
        phase: 'pending',
        items: [{ sessionId: 's-1', title: 'Fix count', state: 'pending', reason: 'unmerged' }],
      },
    });
    expect(resolveGoalStatusKind(blocked)).toBe('blocked');
    expect(goalFilterBucketFor(resolveGoalStatusKind(blocked))).toBe('exception');
    expect(matchesGoalBucket(blocked, 'active')).toBe(true);
    expect(matchesGoalBucket(blocked, 'exception')).toBe(true);
    expect(matchesGoalBucket(blocked, 'delivered')).toBe(false);
    expect(resolveGoalPrimaryAction(blocked)).toBe('retry_closeout');
    expect(goalPrimaryActionLabelKey('retry_closeout')).toBe('bots.activity.closeoutRetry');
    const scheduled = makeGoal({ ...blocked, goalLoop: { rootId: blocked.rootId, sourceInputId: 'request',
      state: 'waiting_system', phase: 'waiting_system', requirement: 'closeout_and_archive',
      attempts: 1, retryAttempts: 0, closeoutAttempts: 0, updatedAt: 101 } });
    expect(resolveGoalStatusKind(scheduled)).toBe('waiting_system');
    expect(goalFilterBucketFor(resolveGoalStatusKind(scheduled))).toBe('progress');
    expect(resolveGoalPrimaryAction(scheduled)).toBe('open_task');
    expect(buildGoalDeliverySteps(scheduled).map(step => step.state)).toEqual(['done', 'done', 'pending']);
    const cleanup = makeGoal({ ...blocked, closeout: { ...blocked.closeout!, goalStatus: 'completed',
      items: [{ sessionId: 's-1', title: 'Fix count', state: 'pending', reason: 'recycle' }] } });
    expect(buildGoalDeliverySteps(cleanup).map(step => step.state)).toEqual(['done', 'done', 'failed']);
    expect(buildGoalDeliverySteps(blocked)).toEqual([
      { id: 'verified', labelKey: 'bots.activity.deliverySteps.tasksEnded', state: 'done' },
      { id: 'delivery', labelKey: 'bots.activity.deliverySteps.projectDelivery', state: 'failed' },
      { id: 'archived', labelKey: 'bots.activity.deliverySteps.verifyAndArchive', state: 'pending' },
    ]);
  });

  it('classifies lifecycle archive failure as blocked with delivery done and archive failed', () => {
    const failed = makeGoal({
      state: 'completed',
      lifecycle: { phase: 'failed', goal: 'archive', requestId: 'r-1', error: 'busy' },
    });
    expect(resolveGoalStatusKind(failed)).toBe('blocked');
    expect(buildGoalDeliverySteps(failed)).toEqual([
      { id: 'verified', labelKey: 'bots.activity.deliverySteps.tasksEnded', state: 'pending' },
      { id: 'delivery', labelKey: 'bots.activity.deliverySteps.projectDelivery', state: 'done' },
      { id: 'archived', labelKey: 'bots.activity.deliverySteps.verifyAndArchive', state: 'failed' },
    ]);
  });

  it('classifies dispatch failure separately from blocked closeout and routes action to main chat', () => {
    const lost = makeGoal({ state: 'failed', failureReason: 'dispatch unavailable', projects: [] });
    expect(resolveGoalStatusKind(lost)).toBe('dispatch_failed');
    expect(matchesGoalBucket(lost, 'exception')).toBe(true);
    expect(resolveGoalPrimaryAction(lost)).toBe('handle_in_main');
    expect(buildGoalDeliverySteps(lost)[0]).toEqual({
      id: 'dispatched',
      labelKey: 'bots.activity.deliverySteps.dispatched',
      state: 'failed',
    });
  });

  it('distinguishes interrupted closeout, failure after dispatch and a new failed request with older work', () => {
    const receipt = { id: 'close', phase: 'working' as const, updatedAt: 10, items: [], inputRevision: '1:1' };
    expect(resolveGoalStatusKind(makeGoal({ closeout: receipt }))).toBe('blocked');
    expect(resolveGoalStatusKind(makeGoal({ closeout: receipt, closeoutInProgress: true }))).toBe('pending_delivery');
    const project = { id: 'prior', title: 'Report', sessionId: 's', progress: null, workbenchUrl: null, revision: 1 };
    const failed = makeGoal({ state: 'failed', projects: [{ ...project, phase: 'failed' }] });
    expect(resolveGoalStatusKind(failed)).toBe('execution_failed');
    expect(matchesGoalBucket(failed, 'exception')).toBe(true);
    const restored = makeGoal({ state: 'failed', projects: [{ ...project, phase: 'completed' }] });
    expect(resolveGoalStatusKind(restored)).toBe('dispatch_failed');
    expect(buildGoalDeliverySteps(restored)[0]?.state).toBe('failed');
  });

  it('includes paused goals inside the waiting bucket so active counts stay consistent', () => {
    const paused = makeGoal({
      state: 'waiting',
      followUp: { anchor: 'a-1', revision: 1, state: 'paused' },
    });
    expect(resolveGoalStatusKind(paused)).toBe('paused');
    expect(goalStatusLabelKey('paused')).toBe('bots.activity.statusLabels.paused');
    expect(matchesGoalBucket(paused, 'active')).toBe(true);
    expect(matchesGoalBucket(paused, 'waiting')).toBe(true);
    expect(resolveGoalPrimaryAction(paused)).toBe('resume_in_main');
  });

  it('distinguishes retrying, pending delivery, reviewing, completed and archived goals', () => {
    const retrying = makeGoal({
      state: 'running',
      goalLoop: {
        rootId: 'g-1', sourceInputId: 'i-1', requirement: 'deliver', state: 'waiting_delivery',
        phase: 'awaiting_delivery', attempts: 1, closeoutAttempts: 0, retryAttempts: 1, updatedAt: 10,
      },
      projects: [{ id: 'p', title: 'Retry', phase: 'retrying', sessionId: 's', progress: null, workbenchUrl: null, revision: 1 }],
    });
    expect(resolveGoalStatusKind(retrying)).toBe('retrying');
    expect(matchesGoalBucket(retrying, 'progress')).toBe(true);

    expect(resolveGoalStatusKind({ ...retrying, state: 'completed', projects: [] })).toBe('pending_delivery');
    expect(buildGoalDeliverySteps(makeGoal({ archivedAt: 5, state: 'failed' })).map(step => step.id)).toEqual(['archived']);
    const pendingDelivery = makeGoal({ state: 'running', closeoutInProgress: true });
    expect(resolveGoalStatusKind(pendingDelivery)).toBe('pending_delivery');
    expect(matchesGoalBucket(pendingDelivery, 'progress')).toBe(true);

    const reviewing = makeGoal({ state: 'reviewing' });
    expect(resolveGoalStatusKind(reviewing)).toBe('reviewing');
    expect(matchesGoalBucket(reviewing, 'progress')).toBe(true);

    const delivered = makeGoal({ state: 'completed' });
    expect(buildGoalDeliverySteps({ ...delivered, retainAfterReport: true }).map(step => step.id)).toEqual(['verified']);
    expect(resolveGoalStatusKind(delivered)).toBe('completed');
    expect(matchesGoalBucket(delivered, 'active')).toBe(false);
    expect(matchesGoalBucket(delivered, 'delivered')).toBe(true);
    expect(resolveGoalPrimaryAction(delivered)).toBe('view_result');
    expect(buildGoalDeliverySteps(delivered)).toEqual([
      { id: 'delivered', labelKey: 'bots.activity.deliverySteps.delivered', state: 'done' },
      { id: 'idleReview', labelKey: 'bots.activity.deliverySteps.idleReview', state: 'pending' },
      { id: 'archived', labelKey: 'bots.activity.deliverySteps.archived', state: 'pending' },
    ]);

    const archived = makeGoal({ state: 'completed', archivedAt: 200 });
    expect(resolveGoalStatusKind(archived)).toBe('archived');
    expect(matchesGoalBucket(archived, 'active')).toBe(false);
    expect(matchesGoalBucket(archived, 'archived')).toBe(true);
    expect(resolveGoalPrimaryAction(archived)).toBe('restore');
  });

  it('keeps active bucket equal to the exact union of waiting, progress and exception buckets', () => {
    const items = [
      makeGoal({ rootId: '1', state: 'waiting' }),
      makeGoal({ rootId: '2', state: 'waiting', followUp: { anchor: 'a', revision: 1, state: 'paused' } }),
      makeGoal({ rootId: '3', state: 'running' }),
      makeGoal({ rootId: '4', state: 'reviewing' }),
      makeGoal({ rootId: '5', state: 'running', closeoutInProgress: true }),
      makeGoal({ rootId: '6', state: 'failed' }),
      makeGoal({ rootId: '7', state: 'completed', lifecycle: { phase: 'failed', goal: 'archive', requestId: 'r' } }),
      makeGoal({ rootId: '8', state: 'completed' }),
      makeGoal({ rootId: '9', state: 'completed', archivedAt: 100 }),
    ];
    const activeCount = items.filter(item => matchesGoalBucket(item, 'active')).length;
    const sum = ['waiting', 'progress', 'exception']
      .reduce((total, bucket) => total + items.filter(item => matchesGoalBucket(item, bucket as 'waiting' | 'progress' | 'exception')).length, 0);
    expect(activeCount).toBe(sum);
  });

  it('filters by assigned project, unassigned project, and search query', () => {
    const assigned = makeGoal({
      title: 'Sync updates',
      description: 'Compare two branches',
      projects: [{ id: 'p-1', title: 'Compare', projectPath: '/work/cindy', projectName: 'Cindy', phase: 'working', sessionId: 's-1', progress: null, workbenchUrl: null, revision: 1 }],
    });
    const unassigned = makeGoal({ rootId: 'g-2', title: 'Weekly summary', projects: [] });
    expect(extractGoalProjects(assigned)).toEqual([{ key: '/work/cindy', label: 'Cindy' }]);
    expect(matchesGoalFilters(assigned, { project: '/work/cindy', query: 'branches' })).toBe(true);
    expect(matchesGoalFilters(assigned, { project: UNASSIGNED_PROJECT_KEY, query: '' })).toBe(false);
    expect(matchesGoalFilters(unassigned, { project: UNASSIGNED_PROJECT_KEY, query: 'weekly' })).toBe(true);
  });

  it('prefers waiting or unfinished session when selecting the current goal task', () => {
    const goal = makeGoal({
      projects: [
        { id: 'p-1', title: 'Done', phase: 'completed', sessionId: 's-1', progress: null, workbenchUrl: null, revision: 1 },
        { id: 'p-2', title: 'Wait', phase: 'waiting', sessionId: 's-2', progress: null, workbenchUrl: null, revision: 1 },
        { id: 'p-3', title: 'Run', phase: 'working', sessionId: 's-3', progress: null, workbenchUrl: null, revision: 1 },
      ],
    });
    expect(currentGoalTask(goal)?.sessionId).toBe('s-2');
  });
});
