import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import type { BuddyActivityPhase, BuddyActivityView } from '../../../shared/buddyActivity';
import { executionProjectLabel } from './ExecutionPicker';

export type GoalStatusKind =
  | 'waiting'
  | 'paused'
  | 'running'
  | 'reviewing'
  | 'retrying'
  | 'waiting_system'
  | 'pending_delivery'
  | 'blocked'
  | 'execution_failed'
  | 'dispatch_failed'
  | 'completed'
  | 'archived';

export type GoalFilterBucket =
  | 'active'
  | 'waiting'
  | 'progress'
  | 'exception'
  | 'delivered'
  | 'archived';

export type GoalActionKind =
  | 'retry_closeout'
  | 'restore'
  | 'confirm_in_main'
  | 'resume_in_main'
  | 'handle_in_main'
  | 'open_task'
  | 'view_result';

export type GoalStatusTone = 'info' | 'warning' | 'danger' | 'success' | 'neutral' | 'review';

export type GoalDeliveryStepState = 'done' | 'pending' | 'failed';

export interface GoalDeliveryStep {
  id: string;
  labelKey: string;
  state: GoalDeliveryStepState;
}

export interface GoalProjectRef {
  key: string;
  label: string;
}

export const UNASSIGNED_PROJECT_KEY = '__unassigned__';

export function extractGoalProjects(item: AgentBotActivityItem): GoalProjectRef[] {
  const seen = new Map<string, string>();
  for (const project of item.projects) {
    const label = executionProjectLabel(project);
    if (!label) continue;
    const key = project.projectPath || label;
    if (!seen.has(key)) seen.set(key, label);
  }
  return [...seen.entries()].map(([key, label]) => ({ key, label }));
}

export function isCloseoutBlocked(item: AgentBotActivityItem): boolean {
  if (item.archivedAt !== undefined || item.goalLoop?.state === 'waiting_system') return false;
  if (item.lifecycle?.phase === 'failed') return true;
  if (item.closeoutInProgress) return false;
  const closeout = item.closeout;
  if (!closeout) return false;
  if (closeout.phase === 'working') return true;
  if (closeout.phase === 'pending' || closeout.phase === 'ready') return true;
  if (closeout.failure) return true;
  return closeout.phase === 'completed' && closeout.goalStatus === 'incomplete';
}

export function isLifecycleTransitioning(item: AgentBotActivityItem): boolean {
  if (item.archivedAt !== undefined) return false;
  if (item.closeoutInProgress) return true;
  return item.lifecycle !== undefined && ['pending', 'cleaning', 'archiving'].includes(item.lifecycle.phase);
}

export function isTaskUnfinishedPhase(phase: BuddyActivityPhase): boolean {
  return phase !== 'completed' && phase !== 'failed';
}

export function resolveGoalStatusKind(item: AgentBotActivityItem): GoalStatusKind {
  if (item.archivedAt !== undefined) return 'archived';
  if (item.goalLoop?.state === 'waiting_system' && item.followUp?.state !== 'paused') return 'waiting_system';
  if (isCloseoutBlocked(item)) return 'blocked';
  if (isLifecycleTransitioning(item)) return 'pending_delivery';
  if (item.followUp?.state === 'paused') return 'paused';
  if (item.goalLoop?.state === 'closing') return 'pending_delivery';
  if (item.goalLoop?.state === 'waiting_user') return 'waiting';
  if (item.goalLoop?.state === 'deciding') return 'reviewing';
  if (item.state === 'failed') {
    return item.projects.some(project => project.phase === 'failed') ? 'execution_failed' : 'dispatch_failed';
  }
  if (item.projects.some(project => project.phase === 'retrying')) {
    return 'retrying';
  }
  if (item.goalLoop?.state === 'waiting_delivery' && item.state !== 'waiting'
    && item.projects.every(project => !isTaskUnfinishedPhase(project.phase))) return 'pending_delivery';
  if (item.state === 'completed') return 'completed';
  if (item.state === 'waiting' || item.followUp?.state === 'unconfirmed'
    || item.projects.some(project => project.phase === 'waiting')) {
    return 'waiting';
  }
  if (item.state === 'reviewing'
    || item.projects.some(project => project.phase === 'reviewing' || project.phase === 'verifying')) {
    return 'reviewing';
  }
  return 'running';
}

export function goalStatusTone(kind: GoalStatusKind): GoalStatusTone {
  switch (kind) {
    case 'waiting':
      return 'warning';
    case 'blocked':
    case 'execution_failed':
    case 'dispatch_failed':
      return 'danger';
    case 'reviewing':
    case 'retrying':
    case 'waiting_system':
    case 'pending_delivery':
      return 'review';
    case 'running':
      return 'info';
    case 'completed':
      return 'success';
    case 'paused':
    case 'archived':
      return 'neutral';
  }
}

export function taskPhaseTone(phase: BuddyActivityPhase): GoalStatusTone {
  switch (phase) {
    case 'waiting':
      return 'warning';
    case 'failed':
      return 'danger';
    case 'reviewing':
    case 'verifying':
    case 'retrying':
      return 'review';
    case 'working':
    case 'queued':
      return 'info';
    case 'completed':
      return 'success';
  }
}

export function goalFilterBucketFor(kind: GoalStatusKind): Exclude<GoalFilterBucket, 'active'> {
  switch (kind) {
    case 'archived':
      return 'archived';
    case 'completed':
      return 'delivered';
    case 'blocked':
    case 'execution_failed':
    case 'dispatch_failed':
      return 'exception';
    case 'waiting':
    case 'paused':
      return 'waiting';
    case 'running':
    case 'reviewing':
    case 'retrying':
    case 'waiting_system':
    case 'pending_delivery':
      return 'progress';
  }
}

export function matchesGoalBucket(item: AgentBotActivityItem, bucket: GoalFilterBucket): boolean {
  const kind = resolveGoalStatusKind(item);
  if (bucket === 'archived') return kind === 'archived';
  if (kind === 'archived') return false;
  if (bucket === 'active') return kind !== 'completed';
  return goalFilterBucketFor(kind) === bucket;
}

export function matchesGoalFilters(
  item: AgentBotActivityItem,
  filters: { project: string; query: string },
): boolean {
  const projects = extractGoalProjects(item);
  if (filters.project === UNASSIGNED_PROJECT_KEY) {
    if (projects.length > 0) return false;
  } else if (filters.project) {
    if (!projects.some(project => project.key === filters.project)) return false;
  }
  const needle = filters.query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [item.title, item.description ?? '', ...projects.map(project => project.label)]
    .some(value => value.toLocaleLowerCase().includes(needle));
}

export function goalStatusLabelKey(kind: GoalStatusKind, item?: AgentBotActivityItem): string {
  if (kind === 'pending_delivery' && item?.closeoutInProgress) {
    return item.closeoutWaitingForTask ? 'bots.activity.waitingForCloseoutTask' : 'bots.activity.closing';
  }
  switch (kind) {
    case 'waiting':
      return 'bots.activity.statusLabels.waiting';
    case 'paused':
      return 'bots.activity.statusLabels.paused';
    case 'running':
      return 'bots.activity.statusLabels.running';
    case 'reviewing':
      return 'bots.activity.statusLabels.reviewing';
    case 'retrying':
      return 'bots.activity.statusLabels.retrying';
    case 'waiting_system':
      return 'bots.activity.waitingSystem';
    case 'pending_delivery':
      return 'bots.activity.statusLabels.pendingDelivery';
    case 'blocked':
      return 'bots.activity.statusLabels.blocked';
    case 'execution_failed':
      return 'bots.collab.status.failed';
    case 'dispatch_failed':
      return 'bots.activity.statusLabels.dispatchFailed';
    case 'completed':
      return 'bots.activity.statusLabels.completed';
    case 'archived':
      return 'bots.activity.archived';
  }
}

export function resolveGoalPrimaryAction(item: AgentBotActivityItem): GoalActionKind {
  const kind = resolveGoalStatusKind(item);
  if (kind === 'archived') return 'restore';
  if (kind === 'blocked') return 'retry_closeout';
  if (kind === 'paused') return 'resume_in_main';
  if (kind === 'waiting') return 'confirm_in_main';
  if (kind === 'dispatch_failed' || kind === 'execution_failed') return 'handle_in_main';
  if (kind === 'completed') return 'view_result';
  return 'open_task';
}

export function goalPrimaryActionLabelKey(action: GoalActionKind): string {
  switch (action) {
    case 'retry_closeout':
      return 'bots.activity.closeoutRetry';
    case 'restore':
      return 'bots.activity.restore';
    case 'confirm_in_main':
      return 'bots.activity.actions.confirmInMain';
    case 'resume_in_main':
      return 'bots.activity.actions.resumeInMain';
    case 'handle_in_main':
      return 'bots.activity.actions.handleInMain';
    case 'view_result':
      return 'bots.activity.actions.viewResult';
    case 'open_task':
      return 'bots.activity.actions.openCurrentTask';
  }
}

export function goalStatusExplanationKey(item: AgentBotActivityItem): string {
  const kind = resolveGoalStatusKind(item);
  if (kind === 'archived') return 'bots.activity.statusHints.archived';
  if (kind === 'blocked') {
    if (item.lifecycle?.phase === 'failed') return 'bots.activity.lifecycleArchiveFailed';
    if (item.closeout?.failure) return `bots.activity.closeoutFailure.${item.closeout.failure}`;
    return 'bots.activity.statusHints.blocked';
  }
  if (kind === 'dispatch_failed') return 'bots.activity.statusHints.dispatchFailed';
  if (kind === 'execution_failed') return 'bots.activity.statusHints.executionFailed';
  if (kind === 'paused') return 'bots.activity.statusHints.paused';
  if (kind === 'retrying') return 'bots.activity.statusHints.retrying';
  if (kind === 'waiting_system') return 'bots.activity.waitingSystemHint';
  if (kind === 'pending_delivery' && item.closeoutInProgress) return goalStatusLabelKey(kind, item);
  if (kind === 'pending_delivery') return item.goalLoop?.state === 'waiting_delivery' && !isLifecycleTransitioning(item)
    ? 'bots.activity.statusLabels.pendingDelivery' : 'bots.activity.statusHints.pendingDelivery';
  if (kind === 'waiting') return 'bots.activity.statusHints.waiting';
  if (kind === 'reviewing') return 'bots.activity.statusHints.reviewing';
  if (kind === 'completed') {
    const closeoutCompleted = item.closeout?.phase === 'completed' && item.closeout.goalStatus !== 'incomplete';
    return closeoutCompleted
      ? 'bots.activity.statusHints.completedClosed'
      : 'bots.activity.statusHints.completedIdleReview';
  }
  return 'bots.activity.statusHints.running';
}

export function goalLatestBrief(item: AgentBotActivityItem): string {
  const loopSummary = item.goalLoop?.summary?.trim();
  if ((item.goalLoop?.state === 'waiting_system' || item.goalLoop?.state === 'waiting_user') && loopSummary) return loopSummary;
  const followSummary = item.followUp?.summary?.trim();
  const resultSummary = item.executionResult?.summary?.trim();
  const latestProgress = item.projects.findLast(project => !project.superseded && project.progress?.trim())?.progress?.trim();
  if (item.state === 'failed' && item.failureReason?.trim()) return item.failureReason.trim();
  if (item.state === 'completed') return loopSummary || resultSummary || followSummary || latestProgress || '';
  return followSummary || loopSummary || latestProgress || resultSummary || '';
}

export function goalHasUnreadProgress(item: AgentBotActivityItem): boolean {
  return item.archivedAt === undefined
    && (Boolean(item.executionUpdated) || item.state === 'running' || item.state === 'reviewing');
}

export function buildGoalDeliverySteps(item: AgentBotActivityItem): GoalDeliveryStep[] {
  const archived = item.archivedAt !== undefined;
  if (archived) {
    return [
      ...(item.state === 'completed' && item.closeout?.goalStatus !== 'incomplete'
        ? [{ id: 'delivered', labelKey: 'bots.activity.deliverySteps.delivered', state: 'done' as const }] : []),
      { id: 'archived', labelKey: 'bots.activity.deliverySteps.archived', state: 'done' },
    ];
  }
  const kind = resolveGoalStatusKind(item);
  const allTasksEnded = item.projects.length > 0 && item.projects.every(project => project.superseded || project.phase === 'completed');
  const closeoutCompleted = item.closeout?.phase === 'completed' && item.closeout.goalStatus !== 'incomplete';
  if (kind === 'waiting_system') {
    return [
      { id: 'verified', labelKey: 'bots.activity.deliverySteps.tasksEnded', state: 'done' },
      { id: 'delivery', labelKey: 'bots.activity.deliverySteps.projectDelivery', state: 'done' },
      { id: 'archived', labelKey: 'bots.activity.deliverySteps.verifyAndArchive', state: 'pending' },
    ];
  }
  if (kind === 'blocked') {
    const cleanupOnly = item.closeout?.goalStatus === 'completed';
    return [
      {
        id: 'verified',
        labelKey: 'bots.activity.deliverySteps.tasksEnded',
        state: allTasksEnded ? 'done' : 'pending',
      },
      {
        id: 'delivery',
        labelKey: 'bots.activity.deliverySteps.projectDelivery',
        state: cleanupOnly ? 'done' : item.lifecycle?.phase === 'failed' ? item.state === 'completed' || closeoutCompleted ? 'done' : 'pending' : 'failed',
      },
      {
        id: 'archived',
        labelKey: 'bots.activity.deliverySteps.verifyAndArchive',
        state: cleanupOnly || item.lifecycle?.phase === 'failed' ? 'failed' : 'pending',
      },
    ];
  }
  if (kind === 'dispatch_failed' || kind === 'execution_failed') {
    return [
      {
        id: 'dispatched',
        labelKey: 'bots.activity.deliverySteps.dispatched',
        state: kind === 'execution_failed' ? 'done' : 'failed',
      },
      {
        id: 'delivery',
        labelKey: 'bots.activity.deliverySteps.projectDelivery',
        state: 'pending',
      },
    ];
  }
  if (kind === 'completed') {
    if (item.retainAfterReport && !closeoutCompleted) {
      return [{ id: 'verified', labelKey: 'bots.activity.deliverySteps.tasksEnded', state: 'done' }];
    }
    return [
      { id: 'delivered', labelKey: 'bots.activity.deliverySteps.delivered', state: 'done' },
      {
        id: 'idleReview',
        labelKey: 'bots.activity.deliverySteps.idleReview',
        state: closeoutCompleted ? 'done' : 'pending',
      },
      { id: 'archived', labelKey: 'bots.activity.deliverySteps.archived', state: 'pending' },
    ];
  }
  return [
    {
      id: 'tasks',
      labelKey: 'bots.activity.deliverySteps.tasksEnded',
      state: allTasksEnded ? 'done' : 'pending',
    },
    { id: 'delivery', labelKey: 'bots.activity.deliverySteps.projectDelivery', state: 'pending' },
    { id: 'archived', labelKey: 'bots.activity.deliverySteps.archived', state: 'pending' },
  ];
}

export function sortGoalTasks(projects: readonly BuddyActivityView[]): BuddyActivityView[] {
  return [...projects].sort((left, right) => {
    const leftOpen = isTaskUnfinishedPhase(left.phase) ? 0 : 1;
    const rightOpen = isTaskUnfinishedPhase(right.phase) ? 0 : 1;
    return leftOpen - rightOpen;
  });
}

export function currentGoalTask(item: AgentBotActivityItem): BuddyActivityView | undefined {
  const withSession = item.projects.filter(project => Boolean(project.sessionId));
  return withSession.find(project => project.phase === 'waiting')
    ?? withSession.find(project => isTaskUnfinishedPhase(project.phase))
    ?? withSession.at(-1);
}

export function goalBadgeClassName(tone: GoalStatusTone): string {
  switch (tone) {
    case 'warning':
      return 'bg-[color-mix(in_srgb,var(--warning-accent)_14%,transparent)] text-[var(--warning-accent)]';
    case 'danger':
      return 'bg-[var(--error-bg)] text-[var(--error-fg)]';
    case 'review':
      return 'bg-[color-mix(in_srgb,var(--bot-unread-bg)_14%,transparent)] text-[var(--text-primary)]';
    case 'info':
      return 'bg-[var(--surface-chip)] text-[var(--text-primary)]';
    case 'success':
      return 'bg-[color-mix(in_srgb,var(--status-success)_14%,transparent)] text-[var(--status-success)]';
    case 'neutral':
      return 'bg-[var(--surface-chip)] text-[var(--text-secondary)]';
  }
}
