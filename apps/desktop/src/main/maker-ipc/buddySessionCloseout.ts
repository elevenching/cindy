import type { ArchiveCandidateRow, ArchiveProtection } from '../task-management/eligibility.js';
import { taskArchiveKeepReason } from '../task-management/eligibility.js';

export const BUDDY_SESSION_CLOSEOUT_REVIEW_PREFIX = 'buddy-closeout-review:';

export type BuddySessionCloseoutTurnOutcome = 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type BuddySessionCloseoutTerminalOutcome = BuddySessionCloseoutTurnOutcome | 'invalid' | 'missing';

export interface BuddySessionCloseoutReviewDecision {
  goal_status: 'completed' | 'incomplete';
  summary?: string;
  retained_note?: string;
  decided_at: number;
  terminal_outcome?: BuddySessionCloseoutTerminalOutcome;
  finalized_at?: number;
}

export interface BuddySessionCloseoutLatestReview {
  goal_status: 'completed' | 'incomplete' | null;
  terminal_outcome: string | null;
  hasNewerUser: boolean;
}

export interface BuddySessionCloseoutProtectionInput {
  row: ArchiveCandidateRow | undefined;
  protection: ArchiveProtection;
  busy: boolean;
  waiting: boolean;
  pending: boolean;
  errorTail: boolean;
  userEngaged: boolean;
  now: number;
  cutoff: number;
}

export function buddySessionCloseoutSkipReason(input: BuddySessionCloseoutProtectionInput): string | null {
  const { row, protection, busy, waiting, pending, errorTail, userEngaged, now, cutoff } = input;
  if (!row) return 'not_found';
  if (row.status !== 'active') return row.status === 'archived' ? 'already_archived' : 'managed';
  if (row.lastActivityAt > cutoff) return 'recent';
  if (busy) return 'running';
  if (waiting || pending || row.queued) return 'pending';
  if (errorTail) return 'error';
  if (userEngaged) return 'user_engaged';
  return taskArchiveKeepReason(row, { now, days: 0, protection, busy: false, waiting: false });
}

export function buddySessionCloseoutReviewRowKeepReason(input: {
  row: ArchiveCandidateRow | undefined;
  ownTurn: boolean;
  now: number;
  protection: ArchiveProtection;
}): string | null {
  if (!input.row) return 'not_found';
  const row = input.ownTurn
    ? { ...input.row, activeTurnStartedAt: null, lastTurnEndedAt: null }
    : input.row;
  return taskArchiveKeepReason(row, {
    now: input.now, days: 0, protection: input.protection, busy: false, waiting: false,
  });
}

export function buddySessionCloseoutReviewInvalidation(input: {
  hasNewerUser: boolean;
  protectionDetail: string;
  rowKeepReason?: string | null;
  busy: boolean;
  waiting: boolean;
  errorTail: boolean;
  userEngaged: boolean;
}): string | null {
  if (input.hasNewerUser || input.userEngaged) return 'user_changed';
  if (input.protectionDetail !== 'clear') return input.protectionDetail;
  if (input.rowKeepReason) return input.rowKeepReason;
  if (input.errorTail) return 'error';
  if (input.waiting) return 'pending';
  if (input.busy) return 'busy';
  return null;
}

export function isBuddySessionCloseoutReviewInput(clientId: string | null | undefined): boolean {
  return typeof clientId === 'string' && clientId.startsWith(BUDDY_SESSION_CLOSEOUT_REVIEW_PREFIX);
}

export function selectExecutionSessionCloseoutSkill(skill: string): string {
  const lines = skill.split(/\r?\n/);
  const execStart = lines.findIndex(line => /^##\s+Execution session idle review\s*$/i.test(line));
  if (execStart === -1) return skill.trim();
  const agentStart = lines.findIndex((line, index) => index < execStart && /^##\s+Agent Bot activity closeout\s*$/i.test(line));
  const prefix = agentStart === -1 ? lines.slice(0, execStart) : lines.slice(0, agentStart);
  return [...prefix, ...lines.slice(execStart)].join('\n').trim();
}

export function buildBuddySessionCloseoutPrompt(skill: string): string {
  return [
    'This session has been idle for 24 hours. Apply the unified closeout skill below to review the original user goal and intent for this session.',
    'This is an execution-session idle review; apply only the execution-session rules included below.',
    'Verify completion against the conversation and actual evidence; do not assume the goal is complete just because work stopped.',
    'Decide the goal outcome before cleaning anything. If the goal is not complete, cannot be verified, or still needs follow-up, preserve the session and all resources needed for follow-up, perform no destructive cleanup, and report `goal_status=incomplete` with a retained note.',
    'Only when the original goal and intent are verified complete may you clean non-deliverable intermediate artifacts and resources that belong to this work and are safe to discard. Preserve deliverables, shared or protected resources, and uncommitted or unmerged work.',
    'Finish by calling `session_closeout` exactly once with `goal_status=completed` after cleanup, or `goal_status=incomplete` with the retained boundary, together with a concise summary and any retained note. Do not archive or delete this session yourself.',
    '',
    selectExecutionSessionCloseoutSkill(skill),
  ].join('\n');
}

export function buddySessionCloseoutDecisionOutcome(input: {
  turnOutcome: BuddySessionCloseoutTurnOutcome;
  decision: BuddySessionCloseoutReviewDecision | undefined;
  stale?: boolean;
}): 'archive' | 'retain' {
  return input.turnOutcome === 'completed' && !input.stale
    && input.decision?.goal_status === 'completed' ? 'archive' : 'retain';
}

export type BuddySessionCloseoutPlan = 'skip' | 'retry_archive' | 'review';

export function planBuddySessionCloseout(input: {
  skipReason: string | null;
  activeReview: boolean;
  latestReview?: BuddySessionCloseoutLatestReview | null;
}): BuddySessionCloseoutPlan {
  if (input.skipReason || input.activeReview) return 'skip';
  const latest = input.latestReview;
  if (!latest || latest.hasNewerUser) return 'review';
  if (latest.terminal_outcome === 'completed') {
    if (latest.goal_status === 'completed') return 'retry_archive';
    if (latest.goal_status === 'incomplete') return 'skip';
  }
  return 'review';
}

export async function settleBuddySessionCloseoutReview(input: {
  turnOutcome: BuddySessionCloseoutTurnOutcome;
  decision: BuddySessionCloseoutReviewDecision | undefined;
  validate?(): Promise<boolean>;
  persist?(record: BuddySessionCloseoutReviewDecision): Promise<void>;
  now?: number;
}): Promise<'archive' | 'retain'> {
  const now = input.now ?? Date.now();
  if (input.turnOutcome !== 'completed' || !input.decision) {
    const record: BuddySessionCloseoutReviewDecision = input.decision
      ? { ...input.decision, terminal_outcome: input.turnOutcome, finalized_at: now }
      : {
          goal_status: 'incomplete',
          decided_at: now,
          terminal_outcome: input.turnOutcome === 'completed' ? 'missing' : input.turnOutcome,
          finalized_at: now,
        };
    await input.persist?.(record);
    return 'retain';
  }
  if (input.decision.goal_status === 'incomplete') {
    await input.persist?.({ ...input.decision, terminal_outcome: 'completed', finalized_at: now });
    return 'retain';
  }
  if (input.validate && !await input.validate()) {
    await input.persist?.({ ...input.decision, terminal_outcome: 'invalid', finalized_at: now });
    return 'retain';
  }
  await input.persist?.({ ...input.decision, terminal_outcome: 'completed', finalized_at: now });
  return input.decision.goal_status === 'completed' ? 'archive' : 'retain';
}

export async function finishBuddySessionCloseoutReview(input: {
  turnOutcome: BuddySessionCloseoutTurnOutcome;
  decision: BuddySessionCloseoutReviewDecision | undefined;
  validate?(): Promise<boolean>;
  persist?(record: BuddySessionCloseoutReviewDecision): Promise<void>;
  archive(): Promise<boolean>;
  now?: number;
}): Promise<'archived' | 'retained'> {
  const outcome = await settleBuddySessionCloseoutReview(input);
  if (outcome !== 'archive') return 'retained';
  const archived = await input.archive();
  if (!archived) {
    await input.persist?.({
      ...input.decision!, terminal_outcome: 'invalid', finalized_at: input.now ?? Date.now(),
    });
    return 'retained';
  }
  return 'archived';
}

export interface BuddySessionCloseoutDeferredArchivePorts {
  now(): number;
  wait(ms: number): Promise<void>;
  turnSettled(): Promise<boolean>;
  reviewBlocked(): Promise<string | null>;
  archive(): Promise<'archived' | 'skipped'>;
  persist(record: BuddySessionCloseoutReviewDecision): Promise<void>;
  timeoutMs?: number;
  intervalMs?: number;
}

export async function completeBuddySessionCloseoutArchive(input: {
  decision: BuddySessionCloseoutReviewDecision;
  ports: BuddySessionCloseoutDeferredArchivePorts;
}): Promise<'archived' | 'retained'> {
  const { decision, ports } = input;
  const deadline = ports.now() + (ports.timeoutMs ?? 15000);
  while (!await ports.turnSettled()) {
    if (ports.now() >= deadline) {
      await ports.persist({ ...decision, terminal_outcome: 'invalid', finalized_at: ports.now() });
      return 'retained';
    }
    await ports.wait(ports.intervalMs ?? 100);
  }
  if (await ports.reviewBlocked()) {
    await ports.persist({ ...decision, terminal_outcome: 'invalid', finalized_at: ports.now() });
    return 'retained';
  }
  const archived = await ports.archive();
  if (archived === 'archived') return 'archived';
  await ports.persist({ ...decision, terminal_outcome: 'invalid', finalized_at: ports.now() });
  return 'retained';
}
