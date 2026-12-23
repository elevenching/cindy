import type { AgentBotActivityItem, AgentBotCloseoutReason } from '../../shared/agentBotActivities.js';
import type { BuddyActivityPhase } from '../../shared/buddyActivity.js';

export type PeerActivityBlockerCode =
  | 'self'
  | 'not_found'
  | 'already_archived'
  | 'not_archived'
  | 'closeout_in_progress'
  | 'activity_busy'
  | 'pending_inputs'
  | 'execution_busy'
  | 'undelivered'
  | 'dirty_worktree'
  | 'unmerged_branch'
  | 'deliverable_inside'
  | 'protected_execution'
  | 'unverified_worktree'
  | 'worktree_cleanup'
  | 'temporary_files'
  | 'project_work'
  | 'lane_tool_history'
  | 'unresolved_closeout'
  | 'waiting_user';

export interface PeerActivityBlocker {
  code: PeerActivityBlockerCode;
  detail?: string;
  sessionId?: string;
  title?: string;
}

export interface PeerCloseoutCheck {
  eligibleForHostDirect: boolean;
  recommendedPath: 'already_archived' | 'host_direct' | 'delegate_activity' | 'blocked';
  blockers: PeerActivityBlocker[];
  hasTemporaryContents: boolean;
  hasLaneToolHistory: boolean;
}

export interface PeerActivityExecutionSnapshot {
  activityId: string;
  sessionId: string;
  title: string;
  phase: BuddyActivityPhase;
  projectPath: string | null;
  projectName: string | null;
  workbenchUrl: string | null;
  sessionStatus: string | null;
}

export interface PeerActivitySnapshot {
  rootId: string;
  title: string;
  state: AgentBotActivityItem['state'];
  archived: boolean;
  archivedAt: number | null;
  updatedAt: number;
  sessionId: string | null;
  canSupplement: boolean;
  closeoutInProgress: boolean;
  isSelf: boolean;
  latestResultExcerpt?: string;
  executions: PeerActivityExecutionSnapshot[];
  closeoutCheck?: PeerCloseoutCheck;
}

export type PeerActivityOperationOutcome =
  | 'closed'
  | 'archived'
  | 'restored'
  | 'answered'
  | 'already_archived'
  | 'already_open'
  | 'skipped'
  | 'blocked'
  | 'failed'
  | 'pending_coordination';

export interface PeerActivityOperationResult {
  rootId: string;
  title?: string;
  outcome: PeerActivityOperationOutcome;
  mode?: 'host_direct' | 'delegated_activity';
  reason?: string;
  blockers?: PeerActivityBlocker[];
  summary?: string;
  verifiedArchived?: boolean | null;
  currentState?: AgentBotActivityItem['state'] | null;
}

export interface PeerBatchSummary {
  total: number;
  succeeded: number;
  alreadyDone: number;
  skipped: number;
  failed: number;
  pending: number;
}

export interface PeerCloseoutCheckExecutionInput {
  sessionId: string;
  title: string;
  status: string | null;
  busy: boolean;
  protected: boolean;
  retainedProtected?: boolean;
  deliveryVisible: boolean;
  artifactsPresent: boolean;
  phases: readonly string[];
  projectPath: string | null;
  workbenchUrl: string | null;
  deferReason?: AgentBotCloseoutReason;
  worktreeStatus:
    | 'none'
    | 'removed'
    | 'recycling'
    | 'clean_merged'
    | 'dirty_files'
    | 'unmerged_branch'
    | 'deliverable_inside'
    | 'protected'
    | 'unverified';
}

export interface PeerCloseoutCheckInput {
  isSelf: boolean;
  archived: boolean;
  canSupplement: boolean;
  closeoutInProgress: boolean;
  activityBusy: boolean;
  hasBlockingInputs: boolean;
  state: AgentBotActivityItem['state'];
  hasUnresolvedCloseout: boolean;
  hasTemporaryContents: boolean;
  hasLaneToolHistory: boolean;
  executions: readonly PeerCloseoutCheckExecutionInput[];
}

const DEFER_HARD_BLOCKERS = new Set<AgentBotCloseoutReason>([
  'busy',
  'viewed',
  'draft',
  'remote_viewed',
  'window_unready',
]);

export function dedupeActivityIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push(id);
  }
  return deduped;
}

export function evaluatePeerActivityCloseoutCheck(input: PeerCloseoutCheckInput): PeerCloseoutCheck {
  if (input.archived) {
    return {
      eligibleForHostDirect: false,
      recommendedPath: 'already_archived',
      blockers: [{ code: 'already_archived' }],
      hasTemporaryContents: input.hasTemporaryContents,
      hasLaneToolHistory: input.hasLaneToolHistory,
    };
  }

  const hardBlockers: PeerActivityBlocker[] = [];
  if (input.isSelf) hardBlockers.push({ code: 'self' });
  if (input.closeoutInProgress) hardBlockers.push({ code: 'closeout_in_progress' });
  if (!input.canSupplement) hardBlockers.push({ code: 'not_found' });
  if (input.activityBusy) hardBlockers.push({ code: 'activity_busy' });
  if (input.hasBlockingInputs) hardBlockers.push({ code: 'pending_inputs' });
  if (input.state === 'waiting') hardBlockers.push({ code: 'waiting_user' });
  else if (input.state === 'running' || input.state === 'reviewing') hardBlockers.push({ code: 'activity_busy' });

  for (const exec of input.executions) {
    if (exec.busy || (exec.deferReason && DEFER_HARD_BLOCKERS.has(exec.deferReason))) {
      hardBlockers.push({
        code: 'execution_busy',
        detail: exec.deferReason,
        sessionId: exec.sessionId,
        title: exec.title,
      });
    }
    if ((exec.protected || exec.worktreeStatus === 'protected')
      && !(exec.retainedProtected && !exec.busy && exec.deliveryVisible && exec.artifactsPresent
        && exec.phases.length && exec.phases.every(phase => phase === 'completed'))) {
      hardBlockers.push({
        code: 'protected_execution',
        sessionId: exec.sessionId,
        title: exec.title,
      });
    }
  }

  if (hardBlockers.length > 0) {
    return {
      eligibleForHostDirect: false,
      recommendedPath: 'blocked',
      blockers: hardBlockers,
      hasTemporaryContents: input.hasTemporaryContents,
      hasLaneToolHistory: input.hasLaneToolHistory,
    };
  }

  const complexity: PeerActivityBlocker[] = [];
  if (input.state === 'failed') complexity.push({ code: 'undelivered' });
  if (input.hasUnresolvedCloseout) complexity.push({ code: 'unresolved_closeout' });
  if (input.hasTemporaryContents) complexity.push({ code: 'temporary_files' });
  if (input.executions.length === 0 && input.hasLaneToolHistory) complexity.push({ code: 'lane_tool_history' });

  for (const exec of input.executions) {
    if (!exec.deliveryVisible || !exec.artifactsPresent || exec.phases.some(phase => phase !== 'completed')) {
      complexity.push({ code: 'undelivered', sessionId: exec.sessionId, title: exec.title });
    }
    if (exec.worktreeStatus === 'dirty_files') {
      complexity.push({ code: 'dirty_worktree', sessionId: exec.sessionId, title: exec.title });
    } else if (exec.worktreeStatus === 'unmerged_branch') {
      complexity.push({ code: 'unmerged_branch', sessionId: exec.sessionId, title: exec.title });
    } else if (exec.worktreeStatus === 'deliverable_inside') {
      complexity.push({ code: 'deliverable_inside', sessionId: exec.sessionId, title: exec.title });
    } else if (exec.worktreeStatus === 'clean_merged' || exec.worktreeStatus === 'recycling') {
      complexity.push({ code: 'worktree_cleanup', sessionId: exec.sessionId, title: exec.title });
    } else if (exec.worktreeStatus === 'unverified') {
      complexity.push({ code: 'unverified_worktree', sessionId: exec.sessionId, title: exec.title });
    }
    if (exec.status === 'active' && Boolean(exec.projectPath || exec.workbenchUrl)) {
      complexity.push({ code: 'project_work', sessionId: exec.sessionId, title: exec.title });
    }
  }

  if (complexity.length > 0) {
    return {
      eligibleForHostDirect: false,
      recommendedPath: 'delegate_activity',
      blockers: complexity,
      hasTemporaryContents: input.hasTemporaryContents,
      hasLaneToolHistory: input.hasLaneToolHistory,
    };
  }

  return {
    eligibleForHostDirect: true,
    recommendedPath: 'host_direct',
    blockers: [],
    hasTemporaryContents: false,
    hasLaneToolHistory: false,
  };
}

export function summarizePeerBatchResults(results: readonly PeerActivityOperationResult[]): PeerBatchSummary {
  let succeeded = 0;
  let alreadyDone = 0;
  let skipped = 0;
  let failed = 0;
  let pending = 0;
  for (const result of results) {
    if (result.outcome === 'closed' || result.outcome === 'archived' || result.outcome === 'restored' || result.outcome === 'answered') {
      succeeded++;
    } else if (result.outcome === 'already_archived' || result.outcome === 'already_open') {
      alreadyDone++;
    } else if (result.outcome === 'skipped' || result.outcome === 'blocked') {
      skipped++;
    } else if (result.outcome === 'failed') {
      failed++;
    } else if (result.outcome === 'pending_coordination') {
      pending++;
    }
  }
  return { total: results.length, succeeded, alreadyDone, skipped, failed, pending };
}

export function formatPeerCoordinationSummaryPrompt(input: {
  userRequestText: string;
  operation: 'closeout' | 'consult';
  results: readonly PeerActivityOperationResult[];
  summary: PeerBatchSummary;
}): string {
  return [
    'All coordinated peer activity operations and host read-back verification have settled for this request.',
    'Write ONE concise unified summary in the user’s language covering what succeeded, what was already in the target state, what was skipped or blocked (with concrete reasons), and any failures.',
    'Base every claim strictly on the verified host read-back fields below (outcome, verifiedArchived, currentState, reason, blockers, summary). Never claim unverified completion or archival.',
    'Do not call manage_activities or coordinate_activities again in this summary turn.',
    JSON.stringify({
      operation: input.operation,
      userRequest: input.userRequestText,
      summary: input.summary,
      results: input.results,
    }),
  ].join('\n');
}
