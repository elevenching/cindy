import type { DbClient } from '../localDb/client/DbClient.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { ARCHIVE_CANDIDATE_SELECT, taskArchiveKeepReason, type ArchiveCandidateRow } from '../task-management/eligibility.js';
import { BUDDY_ACTIVITY_ROW_PREFIX } from '../../shared/buddyActivity.js';
import { parseSessionCreatedBy } from '../../shared/sessionOrigin.js';
import { extractIpcError } from '../../shared/ipcError.js';

export interface BuddyActivityArchiveRequest {
  sessionId: string;
  parentSessionId: string;
  finishedReportAt: number;
  botId: string;
}

interface ArchiveRow extends ArchiveCandidateRow {
  createdBySession: string | null;
  userSendAt: number | null;
  clearedAt: number | null;
  snoozedUntil: number | null;
  botLinked: number;
  activeTeam: number;
  pendingDecision: number;
}

type ArchiveOutcome = 'archived' | 'deferred' | 'ineligible';
export type BuddyArchiveProtection = 'clear' | 'temporary' | 'restored';
interface ArchivePorts {
  client: Pick<DbClient, 'queryOne'>;
  assertCurrent(): void;
  restoreQueue(id: string): Promise<boolean>;
  busy(id: string): boolean;
  isTurnLeaseActive(id: string): Promise<boolean>;
  hasBackgroundWork(id: string): Promise<boolean>;
  protection(id: string, finishedReportAt: number): BuddyArchiveProtection;
}

const REPORT_TIME = "CASE WHEN json_valid(b.context_refs_json) THEN json_extract(b.context_refs_json, '$.finishedReportAt') END";
const followUpExecution = (alias: 'b' | 'later') =>
  `json_extract(CASE WHEN json_valid(${alias}.context_refs_json) THEN ${alias}.context_refs_json END, '$.followUp.executionSessionId')`;
const EXECUTION_ID = `coalesce(b.child_session_id, ${followUpExecution('b')})`;
const DELIVERED = `b.id LIKE '${BUDDY_ACTIVITY_ROW_PREFIX}%' AND b.status = 'completed'
  AND b.completion_delivered_at IS NOT NULL AND b.parent_session_id IS NOT NULL
  AND CASE WHEN json_valid(b.context_refs_json) THEN
    json_extract(b.context_refs_json, '$.version') = 1
    AND json_extract(b.context_refs_json, '$.phase') = 'completed'
    AND json_extract(b.context_refs_json, '$.continuation') IS NULL
    AND json_type(b.context_refs_json, '$.finishedReportAt') = 'integer' END
  AND NOT EXISTS(SELECT 1 FROM bot_delegations later WHERE later.requesting_bot_id = b.requesting_bot_id
    AND later.id LIKE '${BUDDY_ACTIVITY_ROW_PREFIX}%' AND later.child_session_id IS NULL
    AND later.created_at >= b.created_at AND later.id <> b.id
    AND ${followUpExecution('later')} = s.id)`;

const ARCHIVE_ROW = `SELECT candidate.*, s.created_by_session AS createdBySession,
  s.user_send_at AS userSendAt, s.cleared_at AS clearedAt, s.snoozed_until AS snoozedUntil,
  EXISTS(SELECT 1 FROM bot_session_links b WHERE b.session_id = s.id) AS botLinked,
  EXISTS(SELECT 1 FROM orca_teams o WHERE o.lead_session_id = s.id AND o.status = 'active') AS activeTeam,
  EXISTS(SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.role IN ('ask_user', 'plan_review')
    AND m.rewind_at IS NULL AND m.created_at >= COALESCE(s.cleared_at, 0)
    AND CASE WHEN json_valid(m.content) THEN json_extract(m.content, '$.status') = 'pending' ELSE 1 END) AS pendingDecision
  FROM (${ARCHIVE_CANDIDATE_SELECT}) candidate JOIN sessions s ON s.id = candidate.id
  WHERE s.id = ? AND EXISTS(SELECT 1 FROM bot_delegations b WHERE ${EXECUTION_ID} = s.id
    AND ${DELIVERED} AND b.parent_session_id = ? AND b.requesting_bot_id = ? AND (${REPORT_TIME}) = ?)`;

const noWindowProtection = { ready: true, viewed: new Set<string>(), drafts: new Set<string>(), remoteUnknown: false };

/** Only recover published activities. Buildr task status and ordinary past replies are not delivery evidence. */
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

/** Retry temporary protections without discarding a newer turn or an explicit restore. */
export async function archiveDeliveredBuddySession(request: BuddyActivityArchiveRequest, ports: ArchivePorts): Promise<ArchiveOutcome> {
  const { sessionId: id, parentSessionId, botId, finishedReportAt } = request;
  if (id === parentSessionId) return 'ineligible';
  return withSessionRouteLock(id, async () => {
    ports.assertCurrent();
    const row = await ports.client.queryOne<ArchiveRow>(ARCHIVE_ROW, [id, parentSessionId, botId, finishedReportAt]);
    ports.assertCurrent();
    if (!row || row.status !== 'active' || row.source !== 'desktop' || row.botLinked
      || (row.userSendAt ?? 0) > finishedReportAt || (row.clearedAt ?? 0) > finishedReportAt
      || !row.activeTurnStartedAt || row.activeTurnStartedAt > finishedReportAt
      || parseSessionCreatedBy(row.createdBySession)?.sessionId !== parentSessionId) return 'ineligible';

    const reason = taskArchiveKeepReason(row, { now: Date.now(), days: 0, busy: false, protection: noWindowProtection });
    if (reason === 'managed' || reason === 'unknown' && !row.attached) return 'ineligible';
    const protection = () => ports.protection(id, finishedReportAt);
    if (protection() === 'restored') return 'ineligible';
    const stillIdle = () => protection() === 'clear' && !ports.busy(id);
    if (reason || row.activeTeam || row.pendingDecision || (row.snoozedUntil ?? 0) > Date.now() || !stillIdle()
      || !await ports.restoreQueue(id) || await ports.isTurnLeaseActive(id) || await ports.hasBackgroundWork(id)) return 'deferred';

    const beforeWrite = () => {
      ports.assertCurrent();
      if (!stillIdle()) throw new ArchiveProtected();
    };
    try {
      const archived = await patchSessionMetaInDb(id, { status: 'archived' }, {
        routeLockHeld: true, beforeWrite, idleArchiveCutoff: row.lastActivityAt,
      });
      ports.assertCurrent();
      if (archived.status !== 'archived') return 'deferred';
      // Input and editor protection can change while the worker commits. Let
      // those actions keep the task active before the route lock is released.
      if (!stillIdle()) {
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

/** At most one check in flight. A protected task is checked at decreasing
 * frequency until its protections clear or it stops being a candidate. */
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
