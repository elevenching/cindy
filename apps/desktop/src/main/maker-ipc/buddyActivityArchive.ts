import { setTimeout as delay } from 'node:timers/promises';
import type { DbClient } from '../localDb/client/DbClient.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { ARCHIVE_CANDIDATE_SELECT, taskArchiveKeepReason, type ArchiveCandidateRow } from '../task-management/eligibility.js';
import { parseSessionCreatedBy } from '../../shared/sessionOrigin.js';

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
  botLinked: number;
  activeTeam: number;
  pendingDecision: number;
}

type ArchiveRuntime = 'settling' | 'protected' | 'idle';

interface ArchivePorts {
  client: Pick<DbClient, 'queryOne'>;
  assertCurrent(): void;
  restoreQueue(id: string): Promise<boolean>;
  runtime(id: string): ArchiveRuntime;
  isTurnLeaseActive(id: string): Promise<boolean>;
  hasBackgroundWork(id: string): Promise<boolean>;
  protection(id: string, finishedReportAt: number): boolean;
}

const ARCHIVE_ROW = `SELECT candidate.*, s.created_by_session AS createdBySession,
  s.user_send_at AS userSendAt, s.cleared_at AS clearedAt,
  EXISTS(SELECT 1 FROM bot_session_links b WHERE b.session_id = s.id) AS botLinked,
  EXISTS(SELECT 1 FROM orca_teams o WHERE o.lead_session_id = s.id AND o.status = 'active') AS activeTeam,
  EXISTS(SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.role IN ('ask_user', 'plan_review')
    AND m.rewind_at IS NULL AND m.created_at >= COALESCE(s.cleared_at, 0)
    AND CASE WHEN json_valid(m.content) THEN json_extract(m.content, '$.status') = 'pending' ELSE 1 END) AS pendingDecision
  FROM (${ARCHIVE_CANDIDATE_SELECT}) candidate JOIN sessions s ON s.id = candidate.id WHERE s.id = ?`;

const noWindowProtection = { ready: true, viewed: new Set<string>(), drafts: new Set<string>(), remoteUnknown: false };
const RETRY_DELAYS_MS = [0, 300, 1000, 2500, 5000, 10_000, 15_000];

/** Publication is already durable. Let its own turn seal, without waiting for or closing other work. */
export async function archiveDeliveredBuddySession(request: BuddyActivityArchiveRequest, ports: ArchivePorts) {
  const { sessionId: id, parentSessionId, finishedReportAt } = request;
  if (id === parentSessionId) return false;

  for (const wait of RETRY_DELAYS_MS) {
    if (wait) await delay(wait, undefined, { ref: false });
    ports.assertCurrent();
    const runtime = ports.runtime(id);
    if (runtime === 'protected' || ports.protection(id, finishedReportAt)) return false;
    if (runtime === 'settling') continue;
    const outcome = await withSessionRouteLock(id, async () => {
      ports.assertCurrent();
      if (!await ports.restoreQueue(id)) return 'keep';
      ports.assertCurrent();
      const row = await ports.client.queryOne<ArchiveRow>(ARCHIVE_ROW, [id]);
      ports.assertCurrent();
      if (!row || row.status !== 'active' || row.source !== 'desktop' || row.botLinked || row.activeTeam || row.pendingDecision
        || (row.userSendAt ?? 0) > finishedReportAt || (row.clearedAt ?? 0) > finishedReportAt
        || !row.activeTurnStartedAt || row.activeTurnStartedAt > finishedReportAt
        || parseSessionCreatedBy(row.createdBySession)?.sessionId !== parentSessionId) return 'keep';
      const reason = taskArchiveKeepReason(row, { now: Date.now(), days: 0, busy: false, protection: noWindowProtection });
      if (reason) return reason === 'running' ? 'retry' : 'keep';
      if (await ports.isTurnLeaseActive(id)) return 'retry';
      if (await ports.hasBackgroundWork(id)) return 'keep';
      const stillIdle = () => ports.runtime(id) === 'idle' && !ports.protection(id, finishedReportAt);
      const beforeWrite = () => {
        ports.assertCurrent();
        if (!stillIdle()) throw new Error('Buddy execution has new activity');
      };
      ports.assertCurrent();
      if (!stillIdle()) return 'keep';
      const archived = await patchSessionMetaInDb(id, { status: 'archived' }, {
        routeLockHeld: true, beforeWrite, idleArchiveCutoff: row.lastActivityAt,
      });
      ports.assertCurrent();
      // Local input can enter the coordinator while the SQLite worker commits.
      // Route-locked dispatch has yet to run. Keep that input and its task active.
      if (archived.status === 'archived' && !stillIdle()) {
        await patchSessionMetaInDb(id, { status: 'active' }, {
          routeLockHeld: true, beforeWrite: ports.assertCurrent,
        });
        return 'keep';
      }
      return archived.status === 'archived' ? 'archived' : 'keep';
    });
    if (outcome !== 'retry') return outcome === 'archived';
  }
  return false;
}
