import type { DbClient } from '../localDb/client/DbClient.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { taskArchiveKeepReason, type ArchiveCandidateRow } from '../task-management/eligibility.js';
import { BUDDY_ARCHIVE_ROW_SQL, DELIVERED, EXECUTION_ID, REPORT_TIME, type BuddyArchiveGuard } from '../task-management/buddyArchiveGuard.js';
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
}

type ArchiveOutcome = 'archived' | 'deferred' | 'ineligible';
export type BuddyArchiveProtection = 'clear' | 'temporary' | 'restored';
export interface BuddyArchivePorts {
  client: Pick<DbClient, 'queryOne'>;
  assertCurrent(): void;
  restoreQueue(id: string): Promise<boolean>;
  busy(id: string): boolean;
  isTurnLeaseActive(id: string): Promise<boolean>;
  hasBackgroundWork(id: string): Promise<boolean>;
  protection(id: string, finishedReportAt: number): BuddyArchiveProtection;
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
        ORDER BY b.id LIMIT 32`, [after]);
    assertCurrent();
    for (const row of rows) track(row);
    if (rows.length < 32) return;
    after = rows[rows.length - 1]!.activityId;
  }
}

class ArchiveProtected extends Error {}

type ArchiveReadiness =
  | { state: 'ready'; lastActivityAt: number; guard?: BuddyArchiveGuard }
  | { state: 'deferred' | 'ineligible' };

function canArchiveNow({ sessionId, finishedReportAt }: BuddyActivityArchiveRequest, ports: BuddyArchivePorts) {
  return ports.protection(sessionId, finishedReportAt) === 'clear' && !ports.busy(sessionId);
}

export async function inspectDeliveredBuddyArchive(
  request: BuddyActivityArchiveRequest,
  ports: BuddyArchivePorts,
): Promise<ArchiveReadiness> {
  const { sessionId: id, parentSessionId, botId, finishedReportAt } = request;
  if (id === parentSessionId) return { state: 'ineligible' };
  ports.assertCurrent();
  const row = await ports.client.queryOne<ArchiveRow>(BUDDY_ARCHIVE_ROW_SQL, [id, parentSessionId, botId, finishedReportAt]);
  ports.assertCurrent();
  if (!row || row.status !== 'active' || row.source !== 'desktop' || row.botLinked
    || (row.userSendAt ?? 0) > finishedReportAt || (row.clearedAt ?? 0) > finishedReportAt
    || !row.activeTurnStartedAt || row.activeTurnStartedAt > finishedReportAt
    || parseSessionCreatedBy(row.createdBySession)?.sessionId !== parentSessionId) return { state: 'ineligible' };

  const guard = row.duplexProject ? { parentSessionId, botId, finishedReportAt } : undefined;
  const candidate = guard ? { ...row, worktreePath: null, agentBotExecution: 0 } : row;
  const reason = taskArchiveKeepReason(candidate, { now: Date.now(), days: 0, busy: false, protection: noWindowProtection });
  if (reason === 'managed' || reason === 'unknown' && !row.attached
    || ports.protection(id, finishedReportAt) === 'restored') return { state: 'ineligible' };
  if (reason || row.activeTeam || row.pendingDecision || (row.snoozedUntil ?? 0) > Date.now()
    || !await ports.restoreQueue(id) || !canArchiveNow(request, ports)
    || await ports.isTurnLeaseActive(id) || await ports.hasBackgroundWork(id) || !canArchiveNow(request, ports)) {
    return { state: 'deferred' };
  }
  ports.assertCurrent();
  return { state: 'ready', lastActivityAt: row.lastActivityAt, guard };
}

export async function archiveDeliveredBuddySession(request: BuddyActivityArchiveRequest, ports: BuddyArchivePorts): Promise<ArchiveOutcome> {
  const id = request.sessionId;
  return withSessionRouteLock(id, async () => {
    const readiness = await inspectDeliveredBuddyArchive(request, ports);
    if (readiness.state !== 'ready') return readiness.state;

    const beforeWrite = () => {
      ports.assertCurrent();
      if (!canArchiveNow(request, ports)) throw new ArchiveProtected();
    };
    try {
      const preserveFiles = await ports.preserveFiles?.();
      const archived = await patchSessionMetaInDb(id, { status: 'archived' }, {
        routeLockHeld: true, beforeWrite, idleArchiveCutoff: readiness.lastActivityAt, buddyArchiveGuard: readiness.guard,
        ...(ports.preserveFiles && { preserveFiles, ownWorktreeOnly: true }),
      });
      ports.assertCurrent();
      if (archived.status !== 'archived') return 'deferred';
      if (!canArchiveNow(request, ports)) {
        await patchSessionMetaInDb(id, { status: 'active' }, {
          routeLockHeld: true, beforeWrite: ports.assertCurrent,
        });
        return 'ineligible';
      }
      return 'archived';
    } catch (error) {
      ports.assertCurrent();
      if (error instanceof ArchiveProtected || extractIpcError(error)?.code === 'PRECONDITION_FAILED') return 'deferred';
      throw error;
    }
  });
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
