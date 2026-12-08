import { and, desc, eq, exists, getTableColumns, gt, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { AgentBotActivityMessageCursor } from '../../shared/agentBotActivities.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { messages } from '../localDb/schema.js';
import { duplexMetaJson, duplexRoot, duplexRootInput, duplexState, duplexSurface, duplexTargets } from './agentBotLedger.js';

const PAGE_SIZE = 40;

export async function readAgentBotActivityTranscript(
  db: DbClient['drizzle'],
  input: { sessionId: string; rootId: string; clearedAt: number | null; before?: AgentBotActivityMessageCursor },
  legacyProjectIds: readonly string[],
) {
  const { sessionId, rootId, clearedAt, before } = input;
  const visible = and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt),
    clearedAt === null ? undefined : gt(messages.createdAt, clearedAt));
  const boundInputs = db.select({ clientId: messages.clientId }).from(messages)
    .innerJoin(duplexTargets, sql`true`).where(and(visible, eq(messages.role, 'user'),
      duplexSurface, eq(duplexRoot, rootId), sql`${duplexState} in ('running', 'completed', 'failed', 'interrupted')`));
  const boundRoot = db.select({ id: messages.id }).from(messages)
    .innerJoin(duplexTargets, eq(duplexRoot, rootId))
    .where(and(visible, eq(messages.role, 'user'), duplexSurface,
      eq(messages.clientId, duplexRootInput), sql`${duplexState} <> 'accepted'`));
  const source = sql`json_extract(${duplexMetaJson}, '$.replyToClientId')`;
  const publicationRoot = sql`json_extract(${duplexMetaJson}, '$.buddyParallel.rootId')`;
  const publicationInputs = sql`json_extract(${duplexMetaJson}, '$.buddyParallel.inputIds')`;
  const legacyPrefixes = legacyProjectIds.flatMap(id => ['buddy-parallel-progress:' + id + ':',
    'buddy-activity:result:' + id + ':']);
  const legacyPublication = legacyPrefixes.length ? or(inArray(messages.clientId,
    legacyProjectIds.map(id => 'buddy-activity:result:' + id)), ...legacyPrefixes.map(prefix =>
    sql`substr(${messages.clientId}, 1, ${prefix.length}) = ${prefix}`)) : undefined;
  const rowid = sql<number>`${messages}.rowid`;
  const rows = await db.select({ ...getTableColumns(messages), rowid }).from(messages).where(and(visible,
    // The original request must still be visible, even if a supplement survives it.
    exists(boundRoot),
    or(
      and(eq(messages.role, 'user'), inArray(messages.clientId, boundInputs)),
      and(eq(messages.role, 'assistant'),
        sql`json_extract(${duplexMetaJson}, '$.turnCompleted') = 1`,
        sql`coalesce(json_extract(${duplexMetaJson}, '$.botPrivateReply'), 0) != 1`,
        or(and(duplexSurface, eq(publicationRoot, rootId),
          or(isNull(source), inArray(source, boundInputs)),
          sql`not exists (select 1 from json_each(${publicationInputs}) as activity_source
            where ${notInArray(sql`activity_source.value`, boundInputs)})`),
        legacyPublication && and(isNull(publicationRoot), inArray(source, boundInputs), legacyPublication))),
    ),
    before && or(lt(messages.createdAt, before.createdAt),
      and(eq(messages.createdAt, before.createdAt), lt(rowid, before.rowid))),
  )).orderBy(desc(messages.createdAt), desc(rowid)).limit(PAGE_SIZE + 1);

  const page = rows.slice(0, PAGE_SIZE);
  const oldest = page.at(-1);
  const quotes = page.flatMap(row => {
    if (row.role !== 'user') return [];
    try {
      const quote = JSON.parse(row.content)?.replyQuote?.clientId;
      return typeof quote === 'string' ? [quote] : [];
    } catch {
      return [];
    }
  });
  const quoted = alias(messages, 'activity_quote');
  const quoteMeta = sql`case when json_valid(${quoted.agentMeta}) then ${quoted.agentMeta} end`;
  const available = quotes.length ? await db.select({ clientId: quoted.clientId }).from(quoted)
    .where(and(eq(quoted.sessionId, sessionId), isNull(quoted.rewindAt), inArray(quoted.clientId, quotes),
      or(eq(quoted.role, 'user'), and(eq(quoted.role, 'assistant'),
        sql`json_extract(${quoteMeta}, '$.turnCompleted') = 1`,
        sql`coalesce(json_extract(${quoteMeta}, '$.botPrivateReply'), 0) != 1`)),
      clearedAt === null ? undefined : gt(quoted.createdAt, clearedAt))) : [];
  const availableIds = new Set(available.map(row => row.clientId));
  return {
    rows: page.reverse(),
    unavailableQuotes: new Set(quotes.filter(id => !availableIds.has(id))),
    next: rows.length > PAGE_SIZE && oldest ? { createdAt: oldest.createdAt, rowid: oldest.rowid } : null,
  };
}
