import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { agentBotActivityRouteKey, parseAgentBotActivityRouteKey } from '../../shared/botDmThread.js';
import type { AgentBotActivityCloseout, AgentBotActivityItem, AgentBotActivityQuery } from '../../shared/agentBotActivities.js';
import type { BuddyActivityView } from '../../shared/buddyActivity.js';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import type { DbClient } from '../localDb/client/DbClient.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { botSessionLinks, messages, sessions } from '../localDb/schema.js';
import { agentBotAttachmentSummary } from './agentBotAttachments.js';
import { duplexMetaJson, duplexPaused, duplexRoot, duplexRootInput, duplexState, duplexSurface, duplexTargets } from './agentBotLedger.js';
import { extractPlainText } from './agentHandoff.js';

const rootMessage = alias(messages, 'activity_root');

function rootMetadataPath(key: 'agentBotArchivedAt' | 'agentBotCloseout', rootId: string) {
  return /^activity-[a-f0-9]{40}$/.test(rootId) ? `$.${key}ByRoot."${rootId}"` : '$.' + key;
}

export function readAgentBotArchiveTime(meta: unknown, rootId: string): number | null {
  try {
    const value = typeof meta === 'string' ? JSON.parse(meta) : meta;
    const time = /^activity-[a-f0-9]{40}$/.test(rootId) ? value?.agentBotArchivedAtByRoot?.[rootId] : value?.agentBotArchivedAt;
    return typeof time === 'number' ? time : null;
  } catch {
    return null;
  }
}

const rootJson = sql`case when json_valid(${rootMessage.agentMeta}) then ${rootMessage.agentMeta} end`;
const archivedAt = sql<number | null>`json_extract(${rootJson},
  case when ${duplexRootInput} = ${duplexRoot} then '$.agentBotArchivedAt'
    else '$.agentBotArchivedAtByRoot."' || ${duplexRoot} || '"' end)`;

export const duplexRootArchivedAt = sql<number | null>`json_extract(${duplexMetaJson}, '$.agentBotArchivedAt')`;

async function writeActivityRoot(
  owner: { client: DbClient; assertCurrent(): void },
  sessionId: string,
  rootId: string,
  patch: ReturnType<typeof sql>,
  beforeWrite = owner.assertCurrent,
): Promise<boolean> {
  owner.assertCurrent();
  const [row] = await drizzleForWrite(owner.client, beforeWrite).update(messages)
    .set({ agentMeta: patch })
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'),
      isNull(messages.rewindAt), duplexSurface,
      sql`exists (select 1 from ${duplexTargets} where ${duplexRoot} = ${rootId} and ${duplexRootInput} = ${messages.clientId} and ${duplexState} <> 'accepted')`,
      sql`exists (select 1 from ${sessions} where ${sessions.id} = ${messages.sessionId}
        and ${sessions.status} = 'active'
        and (${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt}))`))
    .returning({ id: messages.id });
  owner.assertCurrent();
  return Boolean(row);
}

export function writeAgentBotActivityArchive(
  owner: Parameters<typeof writeActivityRoot>[0], sessionId: string, rootId: string, timestamp: number | null,
  beforeWrite?: () => void,
) {
  const archivePath = rootMetadataPath('agentBotArchivedAt', rootId);
  const closeoutPath = rootMetadataPath('agentBotCloseout', rootId);
  return writeActivityRoot(owner, sessionId, rootId, timestamp === null
    ? sql`json_remove(${duplexMetaJson}, ${archivePath}, ${closeoutPath})`
    : sql`json_set(${duplexMetaJson}, ${archivePath}, ${timestamp})`, beforeWrite);
}

export function writeAgentBotActivityCloseout(
  owner: Parameters<typeof writeActivityRoot>[0], sessionId: string, rootId: string, receipt: AgentBotActivityCloseout,
) {
  const archivePath = rootMetadataPath('agentBotArchivedAt', rootId);
  const closeoutPath = rootMetadataPath('agentBotCloseout', rootId);
  const updated = sql`json_set(${duplexMetaJson}, ${closeoutPath}, json(${JSON.stringify(receipt)}))`;
  return writeActivityRoot(owner, sessionId, rootId, receipt.phase === 'completed'
    ? sql`json_set(${updated}, ${archivePath}, ${Date.now()})` : updated);
}

export async function readAgentBotActivityInbox(
  db: DbClient['drizzle'],
  query: AgentBotActivityQuery,
  bot: { botId: string; clearedAt: number | null },
  projectRows: readonly { rootId: string; view: BuddyActivityView }[],
  pending: (sessionId: string) => boolean,
  activityRunning: (sessionId: string) => boolean = () => false,
): Promise<AgentBotActivityItem[]> {
  const projects = new Map<string, BuddyActivityView[]>();
  for (const row of projectRows) {
    const existing = projects.get(row.rootId) ?? [];
    existing.push(row.view);
    projects.set(row.rootId, existing);
  }
  const activeProjectIds = [...projects].filter(([, rows]) =>
    rows.some(row => row.phase !== 'completed' && row.phase !== 'failed')).map(([id]) => id);

  const root = duplexRoot;
  const state = duplexState;
  const updatedAt = sql<number>`max(${messages.createdAt})`;
  const archiveTime = sql<number | null>`max(${archivedAt})`;
  const sortTime = query.archived ? archiveTime : updatedAt;
  const running = sql<number>`max(case when ${state} in ('accepted', 'running') then 1 else 0 end)`;
  const settled = sql<number>`max(case when ${state} = 'completed' then ${messages.createdAt} else 0 end)`;
  const paused = sql<number>`max(case when ${state} = 'interrupted' and ${duplexPaused} = 1 then ${messages.createdAt} else 0 end)`;
  const failed = sql<number>`max(case when ${state} in ('failed', 'interrupted') then ${messages.createdAt} else 0 end)`;
  const visibleInChat = and(eq(messages.sessionId, query.sessionId), eq(messages.role, 'user'),
    isNull(messages.rewindAt), bot.clearedAt === null ? undefined : gt(messages.createdAt, bot.clearedAt));
  const inputRevision = sql<string>`max(${messages}.rowid) || ':' || count(*)`;
  const rows = await db.select({ root, updatedAt, running, settled, failed, paused, archivedAt: archiveTime, inputRevision }).from(messages)
    .innerJoin(duplexTargets, sql`true`)
    .leftJoin(rootMessage, and(eq(rootMessage.sessionId, messages.sessionId), eq(rootMessage.clientId, duplexRootInput),
      eq(rootMessage.role, 'user'), isNull(rootMessage.rewindAt),
      bot.clearedAt === null ? undefined : gt(rootMessage.createdAt, bot.clearedAt)))
    .where(and(visibleInChat, duplexSurface, isNotNull(rootMessage.id),
      sql`typeof(${root}) = 'text' and length(${root}) between 1 and 256`,
      sql`${state} in ('accepted', 'running', 'completed', 'failed', 'interrupted')`,
      query.rootId ? eq(root, query.rootId) : query.archived ? sql`${archivedAt} is not null` : isNull(archivedAt)))
    .groupBy(root)
    .having(and(sql`max(case when ${state} <> 'accepted' then 1 else 0 end) = 1`,
      query.olderThan ? and(query.archived ? undefined : eq(running, 0),
        !query.archived && activeProjectIds.length ? sql`not (${inArray(root, activeProjectIds)})` : undefined,
        or(lt(sortTime, query.olderThan.updatedAt),
          and(eq(sortTime, query.olderThan.updatedAt), lt(root, query.olderThan.rootId)))) : undefined))
    .orderBy(...(query.archived ? [] : [
      desc(activeProjectIds.length ? sql`case when ${inArray(root, activeProjectIds)} then 1 else ${running} end` : running),
    ]),
      desc(sortTime), desc(root))
    .limit(query.rootId ? 1 : 40);
  if (!rows.length) return [];
  const ids = rows.map(row => row.root);
  const sourceRows = await db.select({ id: messages.clientId, content: messages.content, root,
    closeout: sql<string | null>`json_extract(${duplexMetaJson},
      case when ${duplexRootInput} = ${root} then '$.agentBotCloseout'
        else '$.agentBotCloseoutByRoot."' || ${root} || '"' end)`,
    goal: sql<string | null>`json_extract(duplex_target.value, '$.new.goal')` }).from(messages)
    .innerJoin(duplexTargets, eq(duplexRootInput, messages.clientId))
    .where(and(visibleInChat, inArray(root, ids), duplexSurface));
  const sources = new Map(sourceRows.map(row => [row.root, row]));
  const links = await db.select({ route: botSessionLinks.routeKey, id: sessions.id, title: sessions.title })
    .from(botSessionLinks).innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(eq(botSessionLinks.botId, bot.botId), eq(botSessionLinks.role, 'thread'),
      isNull(botSessionLinks.archivedAt), eq(sessions.source, 'bot'), eq(sessions.status, 'active'),
      inArray(botSessionLinks.routeKey, ids.map(id => agentBotActivityRouteKey(query.sessionId, id)))));
  const lanes = new Map(links.map(link => [parseAgentBotActivityRouteKey(link.route)?.rootClientId, link]));
  const executionIds = query.transcript
    ? [...new Set((projects.get(rows[0]!.root) ?? []).flatMap(project => project.sessionId ? [project.sessionId] : []))]
    : [];
  const executions = executionIds.length ? await db.select({ id: sessions.id, title: sessions.title })
    .from(sessions).where(and(inArray(sessions.id, executionIds), ne(sessions.status, 'deleted'))) : [];
  const executionTitles = new Map(executions.map(row => [row.id, row.title.trim()]));
  return rows.map(row => {
    const source = sources.get(row.root);
    const lane = lanes.get(row.root);
    const related = (projects.get(row.root) ?? []).map(project => {
      const title = project.sessionId ? executionTitles.get(project.sessionId) : undefined;
      return title && title !== DEFAULT_DRAFT_SESSION_TITLE ? { ...project, title } : project;
    });
    const state: AgentBotActivityItem['state'] =
      related.some(project => project.phase === 'waiting') || (lane && pending(lane.id)) ? 'waiting'
        : row.running || (lane && activityRunning(lane.id)) || related.some(project => project.phase !== 'completed' && project.phase !== 'failed') ? 'running'
        : row.paused > row.settled && row.paused >= row.failed ? 'waiting'
        : row.failed > row.settled || related.some(project => project.phase === 'failed') ? 'failed' : 'completed';
    const fallback = source?.goal || (extractPlainText(source?.content) || agentBotAttachmentSummary(source?.content))
      .replace(/\s+/g, ' ').trim().slice(0, 100);
    const title = lane?.title && lane.title !== DEFAULT_DRAFT_SESSION_TITLE ? lane.title : fallback;
    return { rootId: row.root, title,
      sessionId: lane?.id ?? null, updatedAt: row.updatedAt, state,
      canSupplement: source?.root === row.root, projects: related, executionSessionCount: related.length,
      ...(row.archivedAt === null ? {} : { archivedAt: row.archivedAt }),
      ...(query.rootId && { inputRevision: row.inputRevision }),
      ...(source?.closeout && { closeout: readCloseout(source.closeout, row.updatedAt, row.inputRevision) }) };
  });
}

function readCloseout(raw: string, updatedAt: number, inputRevision: string): AgentBotActivityCloseout | undefined {
  try {
    const value = JSON.parse(raw) as AgentBotActivityCloseout | null;
    if (value?.updatedAt === updatedAt && value.inputRevision === inputRevision &&
      typeof value.id === 'string' && Array.isArray(value.items)) return value;
  } catch {
    // Older metadata may not contain a closeout receipt.
  }
}
