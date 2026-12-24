import type { DbClient } from '../localDb/client/DbClient.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { taskArchiveKeepReason, type ArchiveCandidateRow } from '../task-management/eligibility.js';
import { BUDDY_ARCHIVE_ROW_SQL, RETIRED_BUDDY_ARCHIVE_ROW_SQL, DELIVERED, EXECUTION_ID, REPORT_TIME, type BuddyArchiveGuard } from '../task-management/buddyArchiveGuard.js';
import type { BuddyArchiveProtectionDetail } from '../task-management/service.js';
import { parseSessionCreatedBy } from '../../shared/sessionOrigin.js';
import { extractIpcError } from '../../shared/ipcError.js';

export interface BuddyActivityArchiveRequest extends BuddyArchiveGuard {
  sessionId: string;
}

interface ArchiveRow extends ArchiveCandidateRow {
  createdBySession: string | null;
  duplexProject: number | null;
  userSendAt: number | null;
  clearedAt: number | null;
  snoozedUntil: number | null;
  botLinked: number;
  activeTeam: number;
  pendingDecision: number;
  directUserFollowUp: number;
}

type ArchiveOutcome = 'archived' | 'deferred' | 'ineligible';
export type BuddyArchiveDeferReason = 'busy' | 'viewed' | 'draft' | 'remote_viewed' | 'window_unready';
export type BuddyArchiveBlockerReason =
  | 'busy' | 'automation' | 'pending_decision' | 'team' | 'shared' | 'remote' | 'other_goal' | 'follow_up' | 'protected' | 'unverified';
export type ArchiveOutcomeDetail =
  | { outcome: 'archived' | 'ineligible' }
  | { outcome: 'deferred'; reason: BuddyArchiveDeferReason; detail: string };
export type BuddyArchiveProtection = 'clear' | 'temporary' | 'restored';
export interface BuddyArchivePorts {
  client: Pick<DbClient, 'queryOne'>;
  assertCurrent(): void;
  restoreQueue(id: string): Promise<boolean>;
  busy(id: string): boolean;
  isTurnLeaseActive(id: string): Promise<boolean>;
  hasBackgroundWork(id: string): Promise<boolean>;
  protection(id: string, finishedReportAt: number): BuddyArchiveProtection;
  protectionDetail?(id: string, finishedReportAt: number): BuddyArchiveProtectionDetail;
  preserveFiles?(): Promise<boolean>;
}

const noWindowProtection = { ready: true, viewed: new Set<string>(), drafts: new Set<string>(), remoteUnknown: false };

export async function recoverDeliveredBuddySessions(
  client: Pick<DbClient, 'query'>,
  assertCurrent: () => void,
  track: (request: BuddyActivityArchiveRequest) => void,
): Promise<void> {
  let after = '';
  for (;;) {
    assertCurrent();
    const rows = await client.query<BuddyActivityArchiveRequest & { activityId: string }>(
      `SELECT b.id AS activityId, s.id AS sessionId, b.parent_session_id AS parentSessionId,
        b.requesting_bot_id AS botId, (${REPORT_TIME}) AS finishedReportAt
        FROM bot_delegations b JOIN sessions s ON s.id = ${EXECUTION_ID}
        WHERE ${DELIVERED} AND s.status = 'active' AND b.id > ?
          AND CASE WHEN json_valid(b.context_refs_json) THEN
            json_type(b.context_refs_json, '$.duplex') = 'object' ELSE 0 END
        ORDER BY b.id LIMIT 32`, [after]);
    assertCurrent();
    for (const row of rows) track(row);
    if (rows.length < 32) return;
    after = rows[rows.length - 1]!.activityId;
  }
}

class ArchiveProtected extends Error {
  constructor(readonly reason: BuddyArchiveDeferReason, readonly detail: string) {
    super(detail);
  }
}

type ArchiveReadiness =
  | { state: 'ready'; lastActivityAt: number; guard?: BuddyArchiveGuard }
  | { state: 'deferred' | 'ineligible' };

export type ArchiveReadinessDetail =
  | { state: 'ready'; lastActivityAt: number; guard?: BuddyArchiveGuard }
  | { state: 'deferred'; reason: BuddyArchiveDeferReason; detail: string; blocker?: BuddyArchiveBlockerReason }
  | { state: 'ineligible'; reason?: BuddyArchiveBlockerReason; detail?: string };

export function archiveReadinessBlocker(readiness: ArchiveReadinessDetail): BuddyArchiveBlockerReason | undefined {
  if (readiness.state === 'ready') return;
  return readiness.state === 'deferred' ? readiness.blocker ?? 'busy' : readiness.reason ?? 'protected';
}

function readProtectionDetail(
  { sessionId, finishedReportAt }: BuddyActivityArchiveRequest,
  ports: BuddyArchivePorts,
): BuddyArchiveProtectionDetail | 'temporary' {
  return ports.protectionDetail ? ports.protectionDetail(sessionId, finishedReportAt) : ports.protection(sessionId, finishedReportAt);
}

function classifyImmediateBlocker(
  request: BuddyActivityArchiveRequest,
  ports: BuddyArchivePorts,
): { reason: BuddyArchiveDeferReason; detail: string } | null {
  const protection = readProtectionDetail(request, ports);
  if (protection !== 'clear') {
    if (protection === 'viewed' || protection === 'draft' || protection === 'remote_viewed' || protection === 'window_unready') {
      return { reason: protection, detail: protection };
    }
    return { reason: 'busy', detail: 'protection:' + protection };
  }
  if (ports.busy(request.sessionId)) return { reason: 'busy', detail: 'runtime_busy' };
  return null;
}

function canArchiveNow(request: BuddyActivityArchiveRequest, ports: BuddyArchivePorts) {
  return classifyImmediateBlocker(request, ports) === null;
}

export async function inspectDeliveredBuddyArchiveDetail(
  request: BuddyActivityArchiveRequest,
  ports: BuddyArchivePorts,
  retiredRootId?: string,
): Promise<ArchiveReadinessDetail> {
  const { sessionId: id, parentSessionId, botId, finishedReportAt } = request;
  if (id === parentSessionId) return { state: 'ineligible', reason: 'protected' };
  ports.assertCurrent();
  const row = retiredRootId
    ? await ports.client.queryOne<ArchiveRow>(RETIRED_BUDDY_ARCHIVE_ROW_SQL, [id, retiredRootId, parentSessionId, botId, finishedReportAt])
    : await ports.client.queryOne<ArchiveRow>(BUDDY_ARCHIVE_ROW_SQL, [id, parentSessionId, botId, finishedReportAt]);
  ports.assertCurrent();
  if (!row || row.status !== 'active') return { state: 'ineligible', reason: 'unverified', detail: 'session_unavailable' };
  if (row.source !== 'desktop' || row.botLinked || parseSessionCreatedBy(row.createdBySession)?.sessionId !== parentSessionId) {
    return { state: 'ineligible', reason: 'protected', detail: 'ownership' };
  }
  if ((row.clearedAt ?? 0) > finishedReportAt) return { state: 'ineligible', reason: 'protected', detail: 'cleared_after_report' };
  if (row.directUserFollowUp) return { state: 'ineligible', reason: 'follow_up', detail: 'direct_user_follow_up' };
  if (row.remoteHostId || row.agentDeviceId) return { state: 'ineligible', reason: 'remote', detail: 'remote_execution' };
  if (row.activeTeam) return { state: 'deferred', reason: 'busy', detail: 'active_team', blocker: 'team' };
  if (row.orcaRole || row.orcaRemoteLead) return { state: 'ineligible', reason: 'team', detail: 'orca_managed' };
  if (!row.activeTurnStartedAt) return { state: 'ineligible', reason: 'unverified', detail: 'missing_turn' };

  const guard = row.duplexProject ? { parentSessionId, botId, finishedReportAt } : undefined;
  const candidate = guard ? { ...row, worktreePath: null, agentBotExecution: 0 } : row;
  const reason = taskArchiveKeepReason(candidate, { now: Date.now(), days: 0, busy: false, protection: noWindowProtection });
  if (readProtectionDetail(request, ports) === 'restored') return { state: 'ineligible', reason: 'protected', detail: 'restored' };
  if (reason === 'managed') return { state: 'ineligible', reason: 'protected', detail: 'managed' };
  if (reason === 'unknown' && !row.attached) return { state: 'ineligible', reason: row.remoteHostId || row.agentDeviceId ? 'remote' : 'unverified', detail: 'unknown_owner' };
  if (row.pendingDecision) return { state: 'deferred', reason: 'busy', detail: 'pending_decision', blocker: 'pending_decision' };
  if (reason) {
    const blocker: BuddyArchiveBlockerReason = reason === 'shared' ? 'shared'
      : reason === 'automation' ? 'automation' : reason === 'goal' ? 'other_goal'
        : reason === 'pinned' || reason === 'worktree' ? 'protected' : 'busy';
    return { state: 'deferred', reason: 'busy', detail: 'eligibility:' + reason, blocker };
  }
  if ((row.snoozedUntil ?? 0) > Date.now()) return { state: 'deferred', reason: 'busy', detail: 'snoozed', blocker: 'busy' };
  if (!await ports.restoreQueue(id)) return { state: 'deferred', reason: 'busy', detail: 'queue_unrestored', blocker: 'busy' };
  const beforeProbe = classifyImmediateBlocker(request, ports);
  if (beforeProbe) return { state: 'deferred', ...beforeProbe, blocker: 'busy' };
  if (await ports.isTurnLeaseActive(id)) return { state: 'deferred', reason: 'busy', detail: 'turn_lease', blocker: 'busy' };
  if (await ports.hasBackgroundWork(id)) return { state: 'deferred', reason: 'busy', detail: 'background_work', blocker: 'busy' };
  const afterProbe = classifyImmediateBlocker(request, ports);
  if (afterProbe) return { state: 'deferred', ...afterProbe, blocker: 'busy' };
  ports.assertCurrent();
  return { state: 'ready', lastActivityAt: row.lastActivityAt, guard };
}

export async function inspectDeliveredBuddyArchive(
  request: BuddyActivityArchiveRequest,
  ports: BuddyArchivePorts,
): Promise<ArchiveReadiness> {
  const readiness = await inspectDeliveredBuddyArchiveDetail(request, ports);
  return readiness.state === 'deferred' ? { state: 'deferred' } : readiness;
}

export async function archiveDeliveredBuddySessionDetail(
  request: BuddyActivityArchiveRequest,
  ports: BuddyArchivePorts,
): Promise<ArchiveOutcomeDetail> {
  const id = request.sessionId;
  return withSessionRouteLock(id, async () => {
    const readiness = await inspectDeliveredBuddyArchiveDetail(request, ports);
    if (readiness.state === 'ineligible') return { outcome: 'ineligible' };
    if (readiness.state === 'deferred') return { outcome: 'deferred', reason: readiness.reason, detail: readiness.detail };

    const beforeWrite = () => {
      ports.assertCurrent();
      const blocker = classifyImmediateBlocker(request, ports);
      if (blocker) throw new ArchiveProtected(blocker.reason, blocker.detail);
    };
    try {
      const preserveFiles = await ports.preserveFiles?.();
      const archived = await patchSessionMetaInDb(id, { status: 'archived' }, {
        routeLockHeld: true, beforeWrite, idleArchiveCutoff: readiness.lastActivityAt, buddyArchiveGuard: readiness.guard,
        ...(ports.preserveFiles && { preserveFiles, ownWorktreeOnly: true }),
      });
      ports.assertCurrent();
      if (archived.status !== 'archived') return { outcome: 'deferred', reason: 'busy', detail: 'status_unchanged' };
      if (!canArchiveNow(request, ports)) {
        await patchSessionMetaInDb(id, { status: 'active' }, {
          routeLockHeld: true, beforeWrite: ports.assertCurrent,
        });
        return { outcome: 'ineligible' };
      }
      return { outcome: 'archived' };
    } catch (error) {
      ports.assertCurrent();
      if (error instanceof ArchiveProtected) return { outcome: 'deferred', reason: error.reason, detail: error.detail };
      if (extractIpcError(error)?.code === 'PRECONDITION_FAILED') {
        return { outcome: 'deferred', reason: 'busy', detail: 'precondition_failed' };
      }
      throw error;
    }
  });
}

export async function archiveDeliveredBuddySession(request: BuddyActivityArchiveRequest, ports: BuddyArchivePorts): Promise<ArchiveOutcome> {
  return (await archiveDeliveredBuddySessionDetail(request, ports)).outcome;
}

const RETRY_DELAYS = [300, 1000, 5000, 30_000, 300_000];

export function createBuddyArchiveReconciler(
  check: (request: BuddyActivityArchiveRequest) => Promise<ArchiveOutcome>,
  warn: () => void,
) {
  type Entry = { request: BuddyActivityArchiveRequest; attempt: number; due: number };
  const pending = new Map<string, Entry>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  const arm = () => {
    clearTimeout(timer);
    timer = undefined;
    if (running || !pending.size) return;
    let due = Infinity;
    for (const entry of pending.values()) due = Math.min(due, entry.due);
    timer = setTimeout(() => void run(), Math.max(0, due - Date.now()));
    timer.unref();
  };

  async function run() {
    running = true;
    try {
      for (const [id, entry] of [...pending]) {
        if (pending.get(id) !== entry || entry.due > Date.now()) continue;
        const outcome = await check(entry.request).catch(() => { warn(); return 'deferred' as const; });
        if (pending.get(id) !== entry) continue;
        if (outcome !== 'deferred') {
          pending.delete(id);
        } else {
          entry.due = Date.now() + RETRY_DELAYS[entry.attempt]!;
          entry.attempt = Math.min(entry.attempt + 1, RETRY_DELAYS.length - 1);
        }
      }
    } finally {
      running = false;
      arm();
    }
  }

  return {
    track(request: BuddyActivityArchiveRequest) {
      const prior = pending.get(request.sessionId);
      if (prior && prior.request.finishedReportAt >= request.finishedReportAt) return;
      pending.set(request.sessionId, { request, attempt: 0, due: Date.now() });
      arm();
    },
    nudge(sessionId?: string) {
      const due = Date.now() + RETRY_DELAYS[0]!;
      for (const [id, entry] of pending) {
        if (!sessionId || id === sessionId) entry.due = Math.min(entry.due, due);
      }
      arm();
    },
    clear() {
      pending.clear();
      arm();
    },
  };
}
