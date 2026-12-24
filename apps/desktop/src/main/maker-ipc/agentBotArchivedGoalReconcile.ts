import { and, eq } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { sessions } from '../localDb/schema.js';
import { readAgentBotArchiveTime } from './agentBotActivityInbox.js';
import { readAgentBotActivityRoot } from './agentBotLedger.js';
import { REPORT_TIME } from '../task-management/buddyArchiveGuard.js';

export interface ArchivedGoalLeftoverSession {
  sessionId: string;
  title?: string;
  finishedReportAt: number | null;
}

export interface ArchivedGoalWithActiveExecutions {
  parent: string;
  botId: string;
  rootId: string;
  archivedAt: number;
  sessions: ArchivedGoalLeftoverSession[];
}

export interface ArchivedGoalLeftoverBlocker {
  sessionId?: string;
  title?: string;
  code: string;
  detail?: string;
}

export type ArchivedGoalLeftoverAssessment =
  | { state: 'archivable' }
  | { state: 'blocked'; code: string; detail?: string };

export interface ArchivedGoalLeftoverReconcileDeps {
  assertCurrent(): void;
  assess(entry: ArchivedGoalWithActiveExecutions, session: ArchivedGoalLeftoverSession): Promise<ArchivedGoalLeftoverAssessment>;
  archiveSessions(entry: ArchivedGoalWithActiveExecutions): Promise<{
    ok: boolean; archived: string[]; failedSessionId?: string; detail?: string;
  }>;
  restoreGoal(entry: ArchivedGoalWithActiveExecutions): Promise<boolean>;
  afterRestore?(entry: ArchivedGoalWithActiveExecutions, blockers: ArchivedGoalLeftoverBlocker[]): Promise<void>;
  afterArchive?(entry: ArchivedGoalWithActiveExecutions, archived: string[]): Promise<void>;
}

export interface ArchivedGoalLeftoverReconcileResult {
  parent: string;
  botId: string;
  rootId: string;
  action: 'archived_leftovers' | 'restored_goal' | 'failed_restored' | 'failed';
  archived: string[];
  blockers: ArchivedGoalLeftoverBlocker[];
}

interface ArchiveOwner {
  db: DbClient['drizzle'];
  client: DbClient;
  assertCurrent(): void;
}

interface ArchivedGoalRow {
  parent: string;
  botId: string;
  rootId: string;
  sessionId: string;
  finishedReportAt: number | null;
  title: string | null;
}

export async function listArchivedGoalsWithActiveExecutions(
  owner: Pick<ArchiveOwner, 'db' | 'client' | 'assertCurrent'>,
): Promise<ArchivedGoalWithActiveExecutions[]> {
  owner.assertCurrent();
  const rows = await owner.client.query<ArchivedGoalRow>(
    `SELECT b.parent_session_id AS parent, b.requesting_bot_id AS botId,
      json_extract(CASE WHEN json_valid(b.context_refs_json) THEN b.context_refs_json END, '$.duplex.rootId') AS rootId,
      coalesce(b.child_session_id, json_extract(
        CASE WHEN json_valid(b.context_refs_json) THEN b.context_refs_json END,
        '$.followUp.executionSessionId')) AS sessionId,
      (${REPORT_TIME}) AS finishedReportAt,
      s.title AS title
     FROM bot_delegations b
     JOIN sessions s ON s.id = coalesce(b.child_session_id, json_extract(
       CASE WHEN json_valid(b.context_refs_json) THEN b.context_refs_json END,
       '$.followUp.executionSessionId'))
     WHERE s.status = 'active'
       AND json_extract(CASE WHEN json_valid(b.context_refs_json) THEN b.context_refs_json END, '$.duplex.rootId') IS NOT NULL
       AND b.parent_session_id IS NOT NULL`,
  );
  owner.assertCurrent();
  const grouped = new Map<string, { parent: string; botId: string; rootId: string; sessions: Map<string, ArchivedGoalLeftoverSession> }>();
  for (const row of rows) {
    if (!row.parent || !row.botId || !row.rootId || !row.sessionId) continue;
    const key = JSON.stringify([row.parent, row.botId, row.rootId]);
    const group = grouped.get(key) ?? { parent: row.parent, botId: row.botId, rootId: row.rootId, sessions: new Map() };
    if (!group.sessions.has(row.sessionId)) {
      group.sessions.set(row.sessionId, {
        sessionId: row.sessionId,
        ...(row.title ? { title: row.title } : {}),
        finishedReportAt: row.finishedReportAt ?? null,
      });
    }
    grouped.set(key, group);
  }
  const entries: ArchivedGoalWithActiveExecutions[] = [];
  for (const group of grouped.values()) {
    const root = await readAgentBotActivityRoot(owner.db, group.parent, group.rootId);
    owner.assertCurrent();
    if (!root) continue;
    const archivedAt = readAgentBotArchiveTime(root.agentMeta, group.rootId);
    if (archivedAt === null) continue;
    entries.push({
      parent: group.parent, botId: group.botId, rootId: group.rootId, archivedAt,
      sessions: [...group.sessions.values()].sort((left, right) => left.sessionId.localeCompare(right.sessionId)),
    });
  }
  return entries;
}

export async function restoreArchivedAgentBotGoal(
  owner: ArchiveOwner, entry: ArchivedGoalWithActiveExecutions,
): Promise<{ restored: boolean; sessions: string[] }> {
  owner.assertCurrent();
  const root = await readAgentBotActivityRoot(owner.db, entry.parent, entry.rootId);
  owner.assertCurrent();
  if (!root) return { restored: false, sessions: [] };
  const archivedAt = readAgentBotArchiveTime(root.agentMeta, entry.rootId);
  if (archivedAt === null) return { restored: true, sessions: [] };
  const [parent] = await owner.db.select({ clearedAt: sessions.clearedAt }).from(sessions)
    .where(and(eq(sessions.id, entry.parent), eq(sessions.status, 'active'))).limit(1);
  owner.assertCurrent();
  if (!parent) return { restored: false, sessions: [] };
  const restored = await owner.client.tx<{ archived: boolean; restored?: true; sessions: string[] }>('agentBot.archiveIdle', {
    parent: entry.parent, botId: entry.botId, rootId: entry.rootId, rootInputId: root.clientId,
    rootMeta: root.agentMeta, clearedAt: parent.clearedAt ?? null, cutoff: Date.now(),
    restoreAt: archivedAt, lane: null, executions: [],
  }, undefined, owner.assertCurrent);
  owner.assertCurrent();
  return { restored: Boolean(restored.restored), sessions: restored.sessions ?? [] };
}

export async function reconcileArchivedGoalLeftovers(
  owner: Pick<ArchiveOwner, 'db' | 'client' | 'assertCurrent'>,
  deps: ArchivedGoalLeftoverReconcileDeps,
): Promise<ArchivedGoalLeftoverReconcileResult[]> {
  const entries = await listArchivedGoalsWithActiveExecutions(owner);
  const results: ArchivedGoalLeftoverReconcileResult[] = [];
  for (const entry of entries) {
    deps.assertCurrent();
    const blockers: ArchivedGoalLeftoverBlocker[] = [];
    for (const session of entry.sessions) {
      const assessment = await deps.assess(entry, session);
      deps.assertCurrent();
      if (assessment.state === 'blocked') {
        blockers.push({
          sessionId: session.sessionId,
          ...(session.title ? { title: session.title } : {}),
          code: assessment.code,
          ...(assessment.detail ? { detail: assessment.detail } : {}),
        });
      }
    }
    if (blockers.length) {
      const restored = await deps.restoreGoal(entry);
      deps.assertCurrent();
      if (restored) await deps.afterRestore?.(entry, blockers);
      results.push({ parent: entry.parent, botId: entry.botId, rootId: entry.rootId,
        action: restored ? 'restored_goal' : 'failed', archived: [], blockers });
      continue;
    }
    const archived = await deps.archiveSessions(entry);
    deps.assertCurrent();
    if (archived.ok) {
      await deps.afterArchive?.(entry, archived.archived);
      results.push({ parent: entry.parent, botId: entry.botId, rootId: entry.rootId,
        action: 'archived_leftovers', archived: archived.archived, blockers: [] });
      continue;
    }
    const restored = await deps.restoreGoal(entry);
    deps.assertCurrent();
    const failureBlockers: ArchivedGoalLeftoverBlocker[] = [{
      ...(archived.failedSessionId ? { sessionId: archived.failedSessionId } : {}),
      code: 'unverified', detail: archived.detail ?? 'archive_failed',
    }];
    if (restored) await deps.afterRestore?.(entry, failureBlockers);
    results.push({ parent: entry.parent, botId: entry.botId, rootId: entry.rootId,
      action: restored ? 'failed_restored' : 'failed', archived: [], blockers: failureBlockers });
  }
  return results;
}
