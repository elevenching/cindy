import type { DispatchedTaskHostRow, HistoryCursor } from '@cindy/mcps';
import { and, desc, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current.js';
import type { PersistedSessionActivityFacts } from '../localDb/sessionActivityFacts.js';
import { sessions } from '../localDb/schema.js';
import { fallbackDigestPhase, formatPrStatuses } from './taskDigest.js';

export const DISPATCHED_TASKS_HOST_LIMIT = 31;

type ActivityReader = (sessionId: string) => Promise<{
  phase: string;
  currentTurnActive?: boolean;
  interactionKind?: string;
  lastActivityAtMs: number | null;
}>;

type CachedPr = Array<{
  ref: { provider?: 'github' | 'gitlab'; host?: string; owner?: string; repo: string; prNumber: number };
  status?: Parameters<typeof formatPrStatuses>[0][number];
}>;

export interface DispatchedTasksHostDeps {
  ownedExecutions?(caller: string): Promise<string[]>;
  createActivityReader(persisted: ReadonlyMap<string, PersistedSessionActivityFacts>): ActivityReader;
  readCachedPrs(sessionId: string): Promise<CachedPr>;
  now?: () => number;
}

function prLine(entries: CachedPr): string | null {
  if (entries.length === 0) return null;
  return entries
    .map(({ ref, status }) => status
      ? formatPrStatuses([status])
      : ref.provider === 'gitlab'
        ? `MR ${ref.host}/${ref.owner ? `${ref.owner}/` : ''}${ref.repo}!${ref.prNumber}`
        : `PR ${ref.repo}#${ref.prNumber}`)
    .filter(Boolean)
    .join('；') || null;
}

export function createDispatchedTasksReader(deps: DispatchedTasksHostDeps) {
  return async (args: {
    callerSessionId: string;
    sessionIds?: string[] | null;
    includeArchived: boolean;
    activeWithinMinutes: number | null;
    cursor?: HistoryCursor | null;
  }): Promise<{ ok: true; rows: DispatchedTaskHostRow[]; total: number; remaining: number }> => {
    const scopedSessionIds = args.sessionIds ?? null;
    if (scopedSessionIds !== null && scopedSessionIds.length === 0) {
      return { ok: true, rows: [], total: 0, remaining: 0 };
    }
    const now = deps.now?.() ?? Date.now();
    const db = getDbClient().drizzle;
    const activity = sql<number>`COALESCE(${sessions.lastActivityAt}, ${sessions.userSendAt}, ${sessions.updatedAt})`;
    const owned = await deps.ownedExecutions?.(args.callerSessionId) ?? [];
    const creator = sql`case when json_valid(${sessions.createdBySession}) then ${sessions.createdBySession} end`;
    const created = and(
      sql`json_extract(${creator}, '$.kind') = 'session'`,
      sql`json_extract(${creator}, '$.sessionId') = ${args.callerSessionId}`,
      sql`coalesce(trim(cast(json_extract(${creator}, '$.deviceId') as text)), '') = ''`,
    )!;
    const conditions: SQL[] = [
      owned.length ? or(created, inArray(sessions.id, owned))! : created,
      isNull(sessions.hiddenAt),
      or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker'))!,
      ne(sessions.status, 'deleted'),
    ];
    if (scopedSessionIds !== null) conditions.push(inArray(sessions.id, scopedSessionIds));
    if (!args.includeArchived) conditions.push(ne(sessions.status, 'archived'));
    if (args.activeWithinMinutes !== null) conditions.push(sql`${activity} >= ${now - args.activeWithinMinutes * 60_000}`);
    const baseWhere = and(...conditions);
    const [counted] = await db.select({ total: sql<number>`count(*)` }).from(sessions).where(baseWhere);
    const total = Number(counted?.total ?? 0);
    const cursor = args.cursor ?? null;
    const pageWhere = cursor
      ? and(
          baseWhere,
          or(
            sql`${activity} < ${cursor.createdAt}`,
            and(sql`${activity} = ${cursor.createdAt}`, lt(sessions.id, cursor.id)),
          )!,
        )
      : baseWhere;
    const remaining = cursor
      ? Number((await db.select({ total: sql<number>`count(*)` }).from(sessions).where(pageWhere))[0]?.total ?? 0)
      : total;
    const rows = await db
      .select({
        id: sessions.id,
        title: sessions.title,
        status: sessions.status,
        source: sessions.source,
        startedAt: sessions.activeTurnStartedAt,
        endedAt: sessions.lastTurnEndedAt,
        clearedAt: sessions.clearedAt,
        activityAt: activity,
        listPreview: sessions.listPreview,
        listPreviewRole: sessions.listPreviewRole,
      })
      .from(sessions)
      .where(pageWhere)
      .orderBy(desc(activity), desc(sessions.id))
      .limit(DISPATCHED_TASKS_HOST_LIMIT);
    const read = deps.createActivityReader(new Map(rows.map((row) => [row.id, {
      status: row.status,
      title: row.title,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      clearedAt: row.clearedAt,
    }])));
    const out = await Promise.all(rows.map(async (row): Promise<DispatchedTaskHostRow> => {
      const [snapshot, prs] = await Promise.all([
        read(row.id).catch(() => null),
        deps.readCachedPrs(row.id).catch((): CachedPr => []),
      ]);
      const lastAt = snapshot?.lastActivityAtMs ?? row.activityAt ?? null;
      const role = row.listPreviewRole === 'assistant' ? 'assistant' : row.listPreviewRole === 'user' ? 'user' : null;
      return {
        session_id: row.id,
        title: row.title ?? '',
        archived: row.status === 'archived',
        phase: fallbackDigestPhase(snapshot
          ? {
            phase: String(snapshot.phase),
            currentTurnActive: snapshot.currentTurnActive,
            interactionKind: snapshot.interactionKind ?? null,
          }
          : null),
        idle_minutes: typeof lastAt === 'number' && Number.isFinite(lastAt)
          ? Math.max(0, Math.floor((now - lastAt) / 60_000))
          : null,
        pr: prLine(prs),
        last_line: role && row.listPreview ? { role, text: row.listPreview } : null,
        ...(row.source === 'shared' ? { shared: true } : {}),
        activity_at_ms: Number(row.activityAt),
      };
    }));
    return { ok: true, rows: out, total, remaining };
  };
}
