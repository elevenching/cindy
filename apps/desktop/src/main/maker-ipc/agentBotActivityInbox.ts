import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { agentBotActivityRouteKey, parseAgentBotActivityRouteKey } from '../../shared/botDmThread.js';
import type { AgentBotActivityItem, AgentBotActivityQuery } from '../../shared/agentBotActivities.js';
import type { BuddyActivityView } from '../../shared/buddyActivity.js';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import type { DbClient } from '../localDb/client/DbClient.js';
import { botSessionLinks, messages, sessions } from '../localDb/schema.js';
import { agentBotAttachmentSummary } from './agentBotAttachments.js';
import { duplexPaused, duplexRoot, duplexState, duplexSurface, duplexTargets } from './agentBotLedger.js';
import { extractPlainText } from './agentHandoff.js';

export async function readAgentBotActivityInbox(
  db: DbClient['drizzle'],
  query: AgentBotActivityQuery,
  bot: { botId: string; clearedAt: number | null },
  projectRows: readonly { rootId: string; view: BuddyActivityView }[],
  pending: (sessionId: string) => boolean,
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
  const running = sql<number>`max(case when ${state} in ('accepted', 'running') then 1 else 0 end)`;
  const settled = sql<number>`max(case when ${state} = 'completed' then ${messages.createdAt} else 0 end)`;
  const paused = sql<number>`max(case when ${state} = 'interrupted' and ${duplexPaused} = 1 then ${messages.createdAt} else 0 end)`;
  const failed = sql<number>`max(case when ${state} in ('failed', 'interrupted') then ${messages.createdAt} else 0 end)`;
  const visibleInChat = and(eq(messages.sessionId, query.sessionId), eq(messages.role, 'user'),
    isNull(messages.rewindAt), bot.clearedAt === null ? undefined : gt(messages.createdAt, bot.clearedAt));
  const rows = await db.select({ root, updatedAt, running, settled, failed, paused }).from(messages)
    .innerJoin(duplexTargets, sql`true`)
    .where(and(visibleInChat, duplexSurface,
      sql`typeof(${root}) = 'text' and length(${root}) between 1 and 256`,
      sql`${state} in ('running', 'completed', 'failed', 'interrupted')`, query.rootId ? eq(root, query.rootId) : undefined))
    .groupBy(root)
    .having(query.olderThan ? and(eq(running, 0),
      activeProjectIds.length ? sql`not (${inArray(root, activeProjectIds)})` : undefined,
      or(lt(updatedAt, query.olderThan.updatedAt),
        and(eq(updatedAt, query.olderThan.updatedAt), lt(root, query.olderThan.rootId)))) : undefined)
    .orderBy(desc(activeProjectIds.length ? sql`case when ${inArray(root, activeProjectIds)} then 1 else ${running} end` : running),
      desc(updatedAt), desc(root))
    .limit(query.rootId ? 1 : 40);
  if (!rows.length) return [];
  const ids = rows.map(row => row.root);
  const sourceRows = await db.select({ id: messages.clientId, content: messages.content, root,
    goal: sql<string | null>`json_extract(duplex_target.value, '$.new.goal')` }).from(messages)
    .innerJoin(duplexTargets, eq(duplexRoot, messages.clientId))
    .where(and(visibleInChat, inArray(messages.clientId, ids), duplexSurface));
  const sources = new Map(sourceRows.map(row => [row.id, row]));
  const links = await db.select({ route: botSessionLinks.routeKey, id: sessions.id, title: sessions.title })
    .from(botSessionLinks).innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(eq(botSessionLinks.botId, bot.botId), eq(botSessionLinks.role, 'thread'),
      isNull(botSessionLinks.archivedAt), eq(sessions.source, 'bot'), eq(sessions.status, 'active'),
      inArray(botSessionLinks.routeKey, ids.map(id => agentBotActivityRouteKey(query.sessionId, id)))));
  const lanes = new Map(links.map(link => [parseAgentBotActivityRouteKey(link.route)?.rootClientId, link]));
  return rows.map(row => {
    const source = sources.get(row.root);
    const lane = lanes.get(row.root);
    const related = projects.get(row.root) ?? [];
    const state: AgentBotActivityItem['state'] =
      related.some(project => project.phase === 'waiting') || (lane && pending(lane.id)) ? 'waiting'
        : row.running || related.some(project => project.phase !== 'completed' && project.phase !== 'failed') ? 'running'
        : row.paused > row.settled && row.paused >= row.failed ? 'waiting'
        : row.failed > row.settled || related.some(project => project.phase === 'failed') ? 'failed' : 'completed';
    const fallback = source?.goal || (extractPlainText(source?.content) || agentBotAttachmentSummary(source?.content))
      .replace(/\s+/g, ' ').trim().slice(0, 100);
    const title = lane?.title && lane.title !== DEFAULT_DRAFT_SESSION_TITLE ? lane.title : fallback;
    return { rootId: row.root, title,
      sessionId: lane?.id ?? null, updatedAt: row.updatedAt, state,
      canSupplement: source?.root === row.root, projects: related, executionSessionCount: related.length };
  });
}
