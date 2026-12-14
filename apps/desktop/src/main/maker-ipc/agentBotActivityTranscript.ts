import { and, desc, eq, exists, getTableColumns, gt, inArray, isNull, like, lt, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { AgentBotActivityMessageCursor } from '../../shared/agentBotActivities.js';
import { parallelBuddyTarget, readParallelBuddyMeta, type ParallelBuddyMeta } from '../../shared/buddyParallelDm.js';
import {
  readBuddyActivityContextEntries,
  readBuddyActivityPersistedText,
  readBuddyActivityWireText,
  type BuddyActivityContextEntry,
} from '../../shared/buddyActivityContext.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { messages } from '../localDb/schema.js';
import { extractMessagePreview } from '../localDb/mapper.js';
import { agentBotAttachmentBody, agentBotMaterialScope, scopedAgentBotQuote, selectAgentBotAttachments } from './agentBotAttachments.js';
import { duplexMetaJson, duplexRoot, duplexRootInput, duplexState, duplexSurface, duplexTargets } from './agentBotLedger.js';

const PAGE_SIZE = 40;

function rebaseInlineRanges<T extends { start: number; end: number }>(
  ranges: unknown,
  sliceStart: number,
  sliceEnd: number,
): T[] | undefined {
  if (!Array.isArray(ranges) || sliceStart < 0 || sliceEnd < sliceStart) return undefined;
  const rebased = ranges.flatMap((item): T[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const candidate = item as { start?: unknown; end?: unknown };
    if (typeof candidate.start !== 'number' || typeof candidate.end !== 'number') return [];
    if (candidate.start < sliceStart || candidate.end > sliceEnd) return [];
    return [{ ...(item as T), start: candidate.start - sliceStart, end: candidate.end - sliceStart }];
  });
  return rebased.length ? rebased : undefined;
}

function projectSlicedUserContent(rawContent: string, part: string): string {
  const trimmed = part.trim();
  if (!trimmed) return rawContent;
  try {
    const parsed: unknown = JSON.parse(rawContent);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.text !== 'string' || record.text === trimmed) return rawContent;
      const leadingTrim = part.length - part.trimStart().length;
      const rawIndex = record.text.indexOf(part);
      const sliceStart = rawIndex >= 0 ? rawIndex + leadingTrim : record.text.indexOf(trimmed);
      const sliceEnd = sliceStart >= 0 ? sliceStart + trimmed.length : -1;
      const next: Record<string, unknown> = { ...record, text: trimmed };
      for (const key of ['pastedTextRanges', 'slashCommandRanges', 'agentReferences'] as const) {
        if (!Object.hasOwn(next, key)) continue;
        const rebased = rebaseInlineRanges(next[key], sliceStart, sliceEnd);
        if (rebased) next[key] = rebased;
        else delete next[key];
      }
      return JSON.stringify(next);
    }
    if (typeof parsed === 'string') {
      return parsed === trimmed ? rawContent : JSON.stringify(trimmed);
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

function projectScopedBuddyParallelMeta(rawMeta: string, rootId: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMeta);
  } catch {
    return rawMeta;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawMeta;
  const meta = readParallelBuddyMeta(parsed);
  const target = parallelBuddyTarget(meta, rootId);
  if (!meta || !target || !meta.targets || meta.targets.length <= 1) return rawMeta;
  const {
    startupContinuationId: _startupContinuationId,
    pausedAtStartup: _pausedAtStartup,
    delegated: _delegated,
    executionAction: _executionAction,
    silent: _silent,
    targets: _targets,
    ...rest
  } = meta;
  const scopedBuddyParallel: ParallelBuddyMeta = {
    ...rest,
    rootId: target.rootId,
    state: target.state,
    ...(target.startupContinuationId !== undefined ? { startupContinuationId: target.startupContinuationId } : {}),
    ...(target.pausedAtStartup !== undefined ? { pausedAtStartup: target.pausedAtStartup } : {}),
    ...(target.delegated !== undefined ? { delegated: target.delegated } : {}),
    ...(target.executionAction !== undefined ? { executionAction: target.executionAction } : {}),
    ...(target.silent !== undefined ? { silent: target.silent } : {}),
    ...(target.failureReason !== undefined ? { failureReason: target.failureReason } : {}),
    ...(target.speakerLabel !== undefined ? { speakerLabel: target.speakerLabel } : {}),
    ...(target.correlationId !== undefined ? { correlationId: target.correlationId } : {}),
    ...(target.collaborationMode !== undefined ? { collaborationMode: target.collaborationMode } : {}),
    targets: [target],
  };
  return JSON.stringify({ ...(parsed as Record<string, unknown>), buddyParallel: scopedBuddyParallel });
}

function projectActivityTranscriptRow<T extends { role: string; content: string; agentMeta: string | null }>(
  row: T,
  rootId: string,
  quoteSources: ReadonlyMap<string, string | null>,
): T {
  if (row.role !== 'user' || !row.agentMeta) return row;
  const meta = readParallelBuddyMeta(row.agentMeta);
  const target = parallelBuddyTarget(meta, rootId);
  if (!meta || !target) return row;
  const part = typeof target.part === 'string' && target.part.trim() ? target.part : undefined;
  let content = part ? projectSlicedUserContent(row.content, part) : row.content;
  const scope = agentBotMaterialScope(meta, target);
  if (scope.attachmentIds || content.includes('"replyQuote"')) {
    try {
      const body = JSON.parse(content);
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        if (scope.attachmentIds) {
          delete body.duplexAttachments;
          delete body.duplexAttachmentIdentity;
          delete body.files;
          delete body.images;
          Object.assign(body, agentBotAttachmentBody(selectAgentBotAttachments(row.content, scope.attachmentIds, 'input')));
        }
        if (!scope.useQuote) delete body.replyQuote;
        else if (body.replyQuote?.clientId) {
          const source = quoteSources.get(body.replyQuote.clientId);
          const quoteScope = source !== undefined ? scopedAgentBotQuote(readParallelBuddyMeta(source), target) : undefined;
          if (!quoteScope) body.replyQuote.excerpt = '';
          else if (quoteScope.part) body.replyQuote.excerpt = quoteScope.part.slice(0, 480);
        }
        content = JSON.stringify(body);
      }
    } catch {}
  }
  const agentMeta = projectScopedBuddyParallelMeta(row.agentMeta, rootId);
  if (content === row.content && agentMeta === row.agentMeta) return row;
  return { ...row, content, agentMeta };
}

async function readActivityContextByParentInput(
  db: DbClient['drizzle'],
  executionSessionIds: readonly string[],
  parentInputIds: readonly string[],
): Promise<Map<string, BuddyActivityContextEntry[]>> {
  const result = new Map<string, BuddyActivityContextEntry[]>();
  const parentIds = new Set(parentInputIds);
  if (!executionSessionIds.length || !parentIds.size) return result;
  const rows = await db.select({
    content: messages.content,
    agentMeta: messages.agentMeta,
  }).from(messages).where(and(
    inArray(messages.sessionId, [...executionSessionIds]),
    eq(messages.role, 'user'),
    isNull(messages.rewindAt),
    or(like(messages.clientId, 'buddy-activity:dispatch:%'), like(messages.clientId, 'buddy-activity:continue:%')),
  )).orderBy(messages.createdAt, messages.id);
  const seen = new Set<string>();
  for (const row of rows) {
    let meta: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(row.agentMeta ?? '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      meta = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const origin = meta.origin;
    const senderMessageClientId = origin && typeof origin === 'object'
      ? (origin as { senderMessageClientId?: unknown }).senderMessageClientId : undefined;
    if (typeof senderMessageClientId !== 'string' || !parentIds.has(senderMessageClientId)
      || seen.has(senderMessageClientId)) continue;
    seen.add(senderMessageClientId);
    const wireText = readBuddyActivityWireText(meta.agentFacingWireContent);
    const messageText = readBuddyActivityPersistedText(row.content);
    if (!wireText || !messageText) continue;
    const entries = readBuddyActivityContextEntries(messageText, wireText);
    if (entries.length) result.set(senderMessageClientId, entries);
  }
  return result;
}

export async function readAgentBotActivityTranscript(
  db: DbClient['drizzle'],
  input: {
    sessionId: string; rootId: string; clearedAt: number | null; before?: AgentBotActivityMessageCursor;
    executionSessionIds?: readonly string[];
  },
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
  const publishedReply = and(eq(messages.role, 'assistant'),
    sql`json_extract(${duplexMetaJson}, '$.turnCompleted') = 1`,
    sql`coalesce(json_extract(${duplexMetaJson}, '$.botPrivateReply'), 0) != 1`,
    or(and(duplexSurface, eq(publicationRoot, rootId),
      or(isNull(source), inArray(source, boundInputs)),
      sql`not exists (select 1 from json_each(${publicationInputs}) as activity_source
        where ${notInArray(sql`activity_source.value`, boundInputs)})`),
    legacyPublication && and(isNull(publicationRoot), inArray(source, boundInputs), legacyPublication)));
  const publicationKind = sql`json_extract(${duplexMetaJson}, '$.buddyParallel.messageKind')`;
  const [rows, results] = await Promise.all([
    db.select({ ...getTableColumns(messages), rowid }).from(messages).where(and(visible, exists(boundRoot),
      or(and(eq(messages.role, 'user'), inArray(messages.clientId, boundInputs),
        sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null`), publishedReply),
      before && or(lt(messages.createdAt, before.createdAt),
        and(eq(messages.createdAt, before.createdAt), lt(rowid, before.rowid))),
    )).orderBy(desc(messages.createdAt), desc(rowid)).limit(PAGE_SIZE + 1),
    before ? [] : db.select({ clientId: messages.clientId, content: messages.content }).from(messages)
      .where(and(visible, exists(boundRoot), publishedReply,
        or(inArray(publicationKind, ['delivery', 'closeout']), and(isNull(publicationKind),
          or(eq(publicationRoot, rootId), sql`${messages.clientId} like 'buddy-activity:result:%'`)))))
      .orderBy(desc(messages.createdAt), desc(rowid)).limit(1),
  ]);
  const result = results[0];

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
  const available = quotes.length ? await db.select({ clientId: quoted.clientId, agentMeta: quoted.agentMeta }).from(quoted)
    .where(and(eq(quoted.sessionId, sessionId), isNull(quoted.rewindAt), inArray(quoted.clientId, quotes),
      or(eq(quoted.role, 'user'), and(eq(quoted.role, 'assistant'),
        sql`json_extract(${quoteMeta}, '$.turnCompleted') = 1`,
        sql`coalesce(json_extract(${quoteMeta}, '$.botPrivateReply'), 0) != 1`)),
      clearedAt === null ? undefined : gt(quoted.createdAt, clearedAt))) : [];
  const availableIds = new Map(available.flatMap(row => row.clientId ? [[row.clientId, row.agentMeta] as const] : []));
  const inputIds = page.flatMap(row => row.role === 'user' && row.clientId ? [row.clientId] : []);
  const activityContext = await readActivityContextByParentInput(db, input.executionSessionIds ?? [], inputIds);
  return {
    rows: page.reverse().map(row => {
      const projected = projectActivityTranscriptRow(row, rootId, availableIds);
      const entries = row.role === 'user' && row.clientId ? activityContext.get(row.clientId) : undefined;
      if (!entries?.length) return projected;
      let meta: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(projected.agentMeta ?? '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
      } catch {
      }
      return { ...projected, agentMeta: JSON.stringify({ ...meta, buddyActivityContext: entries }) };
    }),
    latestResult: result && { clientId: result.clientId,
      summary: (extractMessagePreview(result.content, 'assistant') ?? '').replace(/\s+/g, ' ').trim().slice(0, 220) },
    unavailableQuotes: new Set(quotes.filter(id => !availableIds.has(id))),
    next: rows.length > PAGE_SIZE && oldest ? { createdAt: oldest.createdAt, rowid: oldest.rowid } : null,
  };
}
