import { createHash } from 'node:crypto';
import { and, eq, gt, inArray, isNull, lte, notInArray, sql } from 'drizzle-orm';
import { parseAgentBotActivityRouteKey, agentBotActivityRouteKey } from '../../shared/botDmThread.js';
import {
  parallelBuddyTarget, parallelBuddyTargets, readParallelBuddyMeta, summarizeParallelBuddyTargets,
  type AgentBotInputTarget, type ParallelBuddyMeta,
} from '../../shared/buddyParallelDm.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { alias } from 'drizzle-orm/sqlite-core';
import { AGENT_BOT_AUTOMATIC_ROUNDS, AGENT_BOT_AUTOMATIC_TURNS } from './agentBotCollaboration.js';
import { botSessionLinks, messages, sessions } from '../localDb/schema.js';
import { readAgentBotInputBody } from './agentBotAttachments.js';
import { capExtremeRoutingText, type AgentBotBackground, type AgentBotBackgroundSource } from './agentBotActivityPolicy.js';
import type { AgentBotRoutingMessage, AgentBotRoutingTurn } from './agentBotDuplex.js';
import { extractPlainText } from './agentHandoff.js';

type Ledger = { db: DbClient['drizzle']; assertCurrent(): void };

export const duplexMetaJson = sql`case when json_valid(${messages.agentMeta}) then ${messages.agentMeta} end`;
export const duplexSurface = sql`json_extract(${duplexMetaJson}, '$.buddyParallel.surface') = 'agent-duplex'`;
export const duplexTargets = sql`json_each(coalesce(json_extract(${duplexMetaJson}, '$.buddyParallel.targets'),
  json_array(json_extract(${duplexMetaJson}, '$.buddyParallel')))) AS duplex_target`;
export const duplexRoot = sql<string>`json_extract(duplex_target.value, '$.rootId')`;
export const duplexState = sql<string>`json_extract(duplex_target.value, '$.state')`;
export const duplexPaused = sql<number>`json_extract(duplex_target.value, '$.pausedAtStartup')`;

export const duplexRootInput = sql<string>`coalesce(json_extract(duplex_target.value, '$.rootInputId'), ${duplexRoot})`;

export async function hasPendingAgentBotOwnerInput(owner: Ledger, sessionId: string, rootId: string, coveredInputs: readonly string[]) {
  const [row] = await owner.db.select({ id: messages.id }).from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(duplexTargets, eq(duplexRoot, rootId))
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'), eq(sessions.status, 'active'),
      isNull(messages.rewindAt), sql`(${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt})`,
      duplexSurface, eq(duplexState, 'running'), notInArray(messages.clientId, [...new Set([rootId, ...coveredInputs])]),
      sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null
        and coalesce(json_extract(duplex_target.value, '$.delegated'), 0) = 0`)).limit(1);
  owner.assertCurrent();
  return Boolean(row);
}

export async function readAgentBotActivityQuestionSource(owner: Ledger, laneId: string, questionId: string, requestId: string) {
  const [question] = await owner.db.select({ source: sql<string | null>`json_extract(${duplexMetaJson}, '$.replyToClientId')`,
    routeKey: botSessionLinks.routeKey, botId: botSessionLinks.botId })
    .from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(and(eq(messages.sessionId, laneId), eq(messages.clientId, questionId), eq(messages.role, 'ask_user'),
      eq(sessions.status, 'active'), isNull(sessions.remoteHostId), isNull(sessions.agentDeviceId), isNull(messages.rewindAt),
      eq(botSessionLinks.role, 'thread'), isNull(botSessionLinks.archivedAt),
      sql`(${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt})`,
      sql`json_extract(case when json_valid(${messages.content}) then ${messages.content} end, '$.requestId') = ${requestId}`)).limit(1);
  owner.assertCurrent();
  const route = question && parseAgentBotActivityRouteKey(question.routeKey);
  const source = question?.source;
  if (!route || !source?.startsWith('agent-bot-activity-input:')) return;
  const [input] = await owner.db.select({ id: messages.clientId }).from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(botSessionLinks, and(eq(botSessionLinks.sessionId, sessions.id), eq(botSessionLinks.botId, question.botId),
      eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt)))
    .innerJoin(duplexTargets, eq(duplexRoot, route.rootClientId))
    .where(and(eq(messages.sessionId, route.rootSessionId), eq(messages.role, 'user'), isNull(messages.rewindAt),
      eq(sessions.status, 'active'), duplexSurface,
      sql`(${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt})`,
      sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null`,
      sql`('agent-bot-activity-input:' || ${messages.clientId} = ${source}
        or json_extract(duplex_target.value, '$.startupContinuationId') = ${source})`)).limit(1);
  owner.assertCurrent();
  if (!input?.id) return;
  return { ...route, botId: question.botId, ownerInputId: input.id, assignmentId: source };
}

export async function readAgentBotActivityRoot(db: Ledger['db'], sessionId: string, rootId: string) {
  const [row] = await db.select({ clientId: messages.clientId, content: messages.content, agentMeta: messages.agentMeta })
    .from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(duplexTargets, eq(duplexRoot, rootId))
    .where(and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt), eq(messages.role, 'user'),
      eq(messages.clientId, duplexRootInput), eq(sessions.status, 'active'),
      /^activity-[a-f0-9]{40}$/.test(rootId) ? undefined : eq(messages.clientId, rootId),
      sql`(${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt})`,
      duplexSurface, sql`${duplexState} <> 'accepted'`)).limit(1);
  const target = parallelBuddyTarget(readParallelBuddyMeta(row?.agentMeta), rootId);
  return row?.clientId && target ? { ...row, clientId: row.clientId, target } : undefined;
}

export function agentBotPublicationId(rootId: string, turnId: string, postKey: string): string {
  return 'agent-bot-publication:' + createHash('sha256').update(JSON.stringify([rootId, turnId, postKey])).digest('hex');
}

export async function readActivityTurnPosts(owner: Ledger, sessionId: string, rootId: string, turnId: string) {
  const rows = await owner.db.select({ content: messages.content,
    messageKind: sql<string | null>`json_extract(${duplexMetaJson}, '$.buddyParallel.messageKind')`,
  }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'assistant'), isNull(messages.rewindAt),
      duplexSurface, sql`json_extract(${duplexMetaJson}, '$.buddyParallel.rootId') = ${rootId}
        and json_extract(${duplexMetaJson}, '$.buddyParallel.turnId') = ${turnId}
        and json_extract(${duplexMetaJson}, '$.buddyParallel.origin') = 'activity_post'`));
  owner.assertCurrent();
  return rows;
}

function visibleMessageFilter(sessionId: string, clearedAt: number | null) {
  return and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt),
    clearedAt === null ? undefined : gt(messages.createdAt, clearedAt));
}

export async function updateAgentBotInput(
  owner: Ledger & { client: DbClient },
  sessionId: string,
  inputId: string,
  update: (meta: ParallelBuddyMeta) => ParallelBuddyMeta | undefined,
): Promise<boolean> {
  const filter = and(eq(messages.sessionId, sessionId), eq(messages.clientId, inputId),
    eq(messages.role, 'user'), isNull(messages.rewindAt),
    sql`exists (select 1 from ${sessions} where ${sessions.id} = ${messages.sessionId}
      and ${sessions.status} = 'active'
      and (${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt}))`);
  for (;;) {
    const [row] = await owner.db.select({ meta: messages.agentMeta }).from(messages).where(filter).limit(1);
    owner.assertCurrent();
    const meta = readParallelBuddyMeta(row?.meta);
    if (!row?.meta || meta?.surface !== 'agent-duplex') return false;
    const next = update(meta);
    if (!next) return false;
    const [written] = await drizzleForWrite(owner.client, owner.assertCurrent).update(messages)
      .set({ agentMeta: sql`json_set(${duplexMetaJson}, '$.buddyParallel', json(${JSON.stringify(next)}))` })
      .where(and(filter, eq(messages.agentMeta, row.meta))).returning({ id: messages.id });
    owner.assertCurrent();
    if (written) return true;
  }
}

export function patchAgentBotTarget(meta: ParallelBuddyMeta, rootId: string,
  patch: Partial<Pick<AgentBotInputTarget, 'state' | 'pausedAtStartup' | 'startupContinuationId' | 'delegated' | 'executionAction' | 'silent' | 'deliveredToActivity'>>,
  retryFrom?: 'failed' | 'interrupted',
): ParallelBuddyMeta | undefined {
  const target = parallelBuddyTarget(meta, rootId);
  if (!target || (retryFrom ? target.state !== retryFrom : target.state !== 'accepted' && target.state !== 'running')) return;
  if (!meta.targets) {
    return { ...meta, ...patch };
  }
  const targets = meta.targets.map(entry => entry.rootId === rootId ? { ...entry, ...patch } : entry);
  return { ...meta, targets, state: summarizeParallelBuddyTargets(targets) };
}

export async function readAgentBotRoutingTurns(owner: Ledger, sessionId: string, clearedAt: number | null) {
  const rows = await owner.db.select({ id: messages.clientId, role: messages.role, content: messages.content, meta: messages.agentMeta })
    .from(messages).where(and(visibleMessageFilter(sessionId, clearedAt), duplexSurface,
      sql`(${messages.role} = 'user' or (${messages.role} = 'assistant' and json_extract(${duplexMetaJson}, '$.turnCompleted') = 1))`))
    .orderBy(messages.createdAt, messages.id);
  owner.assertCurrent();
  return indexAgentBotTurns(rows);
}

export async function reserveAgentBotAutomaticTurns(
  owner: Ledger & { client: DbClient }, sessionId: string, inputId: string, turnIds: readonly string[], depth: number,
) {
  if (depth > AGENT_BOT_AUTOMATIC_ROUNDS || turnIds.length > AGENT_BOT_AUTOMATIC_TURNS) return false;
  const path = '$.agentBotAutomaticTurns';
  const reserved = sql`select value as turnId from json_each(${duplexMetaJson}, ${path})
    union select value as turnId from json_each(${JSON.stringify(turnIds)})`;
  const later = alias(messages, 'agent_bot_later_input');
  const [row] = await drizzleForWrite(owner.client, owner.assertCurrent).update(messages)
    .set({ agentMeta: sql`json_set(${duplexMetaJson}, ${path}, json((select json_group_array(turnId) from (${reserved}))))` })
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, inputId), eq(messages.role, 'user'),
      isNull(messages.rewindAt), duplexSurface,
      sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null`,
      sql`(select count(*) from (${reserved})) <= ${AGENT_BOT_AUTOMATIC_TURNS}`,
      sql`not exists (select 1 from ${messages} as agent_bot_later_input where ${later.sessionId} = ${sessionId}
        and ${later}.rowid > ${messages}.rowid and ${later.role} = 'user' and ${later.rewindAt} is null
        and case when json_valid(${later.agentMeta}) then
          json_extract(${later.agentMeta}, '$.buddyParallel.surface') = 'agent-duplex'
          and json_extract(${later.agentMeta}, '$.buddyParallel.receipt') is null end)`))
    .returning({ id: messages.id });
  owner.assertCurrent();
  return Boolean(row);
}

export async function readAgentBotEventIndex(owner: Ledger, sessionId: string, clearedAt: number | null, inputId: string) {
  const position = sql<number>`${messages}.rowid`;
  const current = owner.db.select({ position }).from(messages)
    .where(and(visibleMessageFilter(sessionId, clearedAt), eq(messages.clientId, inputId))).limit(1);
  const rows = await owner.db.select({ id: messages.clientId, role: messages.role, content: messages.content,
    meta: messages.agentMeta, position }).from(messages)
    .where(and(visibleMessageFilter(sessionId, clearedAt), duplexSurface, lte(position, sql`(${current})`),
      sql`(${messages.role} = 'user' or (${messages.role} = 'assistant' and json_extract(${duplexMetaJson}, '$.turnCompleted') = 1))`))
    .orderBy(position);
  owner.assertCurrent();
  const watermarks = new Map<string, number>();
  const indexed = rows.flatMap(row => {
    const meta = readParallelBuddyMeta(row.meta);
    if (!row.id || !meta || (row.role !== 'user' && row.role !== 'assistant')) return [];
    const targets = parallelBuddyTargets(meta).filter(target => target.state !== 'accepted');
    if (row.role === 'user' && row.id !== inputId) {
      for (const target of targets) {
        if (target.deliveredToActivity || target.state === 'completed') watermarks.set(target.rootId, row.position);
      }
    }
    if (row.role === 'user' && meta.receipt && row.id !== inputId) return [];
    return [{
      id: row.id, role: row.role, position: row.position, rootIds: targets.map(target => target.rootId),
      text: capExtremeRoutingText(extractPlainText(row.content) ||
        readAgentBotInputBody(row.content).duplexAttachments?.map(file => file.name).join(', ') || ''),
    }] satisfies AgentBotRoutingMessage[];
  });
  return { messages: indexed, watermarks };
}

export function indexAgentBotTurns(rows: readonly {
  id: string | null; role: string; content: string; meta: unknown;
}[]): AgentBotRoutingTurn[] {
  const key = (rootId: string, inputId: string) => JSON.stringify([rootId, inputId]);
  const answers = new Map<string, { answerId: string; answerExcerpt: string }>();
  const known = new Set(rows.flatMap(row => {
    const meta = readParallelBuddyMeta(row.meta);
    if (row.role !== 'user' || !row.id || !meta) return [];
    return parallelBuddyTargets(meta).filter(target =>
      (target.rootInputId ?? target.rootId) === row.id && target.state !== 'accepted').map(target => target.rootId);
  }));
  for (const row of rows) {
    const meta = readParallelBuddyMeta(row.meta);
    if (row.role !== 'assistant' || !meta || !row.id) continue;
    const answer = { answerId: row.id, answerExcerpt: capExtremeRoutingText(extractPlainText(row.content)) };
    for (const inputId of meta.inputIds ?? []) answers.set(key(meta.rootId, inputId), answer);
  }
  return rows.flatMap(row => {
    const meta = readParallelBuddyMeta(row.meta);
    if (row.role !== 'user' || !meta || meta.receipt || !row.id) return [];
    const inputId = row.id;
    const fullText = extractPlainText(row.content) ||
      readAgentBotInputBody(row.content).duplexAttachments?.map(file => file.name).join(', ') || '';
    return parallelBuddyTargets(meta).filter(target => target.state !== 'accepted' && known.has(target.rootId))
      .map(target => ({
        rootId: target.rootId,
        inputId,
        ownerText: capExtremeRoutingText(target.part?.trim() || fullText),
        ...answers.get(key(target.rootId, inputId)),
      }));
  });
}

export async function readAgentBotBackground(owner: Ledger, input: {
  sessionId: string;
  botId: string;
  clearedAt: number | null;
  target?: AgentBotInputTarget;
  quote?: AgentBotBackground['quote'];
  sourceSnapshots?: ReadonlyMap<string, Omit<AgentBotBackgroundSource, 'rootId' | 'sessionId'>>;
}): Promise<AgentBotBackground | undefined> {
  const { sessionId, target, quote } = input;
  const selected = target?.context?.turns ?? [];
  const requestedActivities = target?.context?.activities ?? [];
  const selectedMessages = target?.context?.messages ?? [];
  if (!target?.new && !selected.length && !selectedMessages.length && !requestedActivities.length && !quote) return;
  const ids = [...new Set([...selectedMessages, ...selected.flatMap(turn => turn.answerId ? [turn.inputId, turn.answerId] : [turn.inputId])])];
  const rows = new Map<string, { role: string; content: string; meta: unknown; createdAt: number }>();
  for (let i = 0; i < ids.length; i += 400) {
    const batch = await owner.db.select({ id: messages.clientId, role: messages.role, content: messages.content,
      meta: messages.agentMeta, createdAt: messages.createdAt })
      .from(messages).where(and(visibleMessageFilter(sessionId, input.clearedAt), duplexSurface,
        inArray(messages.clientId, ids.slice(i, i + 400))));
    owner.assertCurrent();
    for (const row of batch) if (row.id) rows.set(row.id, row);
  }
  const turns = selected.flatMap(ref => {
    const source = rows.get(ref.inputId);
    const sourceTarget = source?.role === 'user'
      ? parallelBuddyTarget(readParallelBuddyMeta(source.meta), ref.rootId)
      : undefined;
    if (!source || !sourceTarget) return [];
    const answer = ref.answerId ? rows.get(ref.answerId) : undefined;
    const answerMeta = readParallelBuddyMeta(answer?.meta);
    const final = answer?.role === 'assistant' && answerMeta?.rootId === ref.rootId
      && answerMeta.inputIds?.includes(ref.inputId) ? answer : undefined;
    return [{ rootId: ref.rootId, inputId: ref.inputId, ownerText: sourceTarget.part?.trim() || extractPlainText(source.content), createdAt: source.createdAt,
      attachments: readAgentBotInputBody(source.content).duplexAttachments?.map(({ id, name, url }) => ({ id, name, url })),
      ...(final && { answerId: ref.answerId, answer: extractPlainText(final.content), answerCreatedAt: final.createdAt }) }];
  });
  const turnRootIds = new Set(turns.map(turn => turn.rootId));
  const validRequested: string[] = [];
  for (const rootId of requestedActivities) {
    if (turnRootIds.has(rootId)) {
      validRequested.push(rootId);
      continue;
    }
    const existing = await readAgentBotActivityRoot(owner.db, sessionId, rootId);
    owner.assertCurrent();
    if (existing) validRequested.push(rootId);
  }
  const rootIds = [...new Set([...validRequested, ...turns.map(turn => turn.rootId)])];
  const lanes = new Map<string, string>();
  for (let i = 0; i < rootIds.length; i += 400) {
    const links = await owner.db.select({ id: botSessionLinks.sessionId, route: botSessionLinks.routeKey })
      .from(botSessionLinks).where(and(eq(botSessionLinks.botId, input.botId), eq(botSessionLinks.role, 'thread'),
        isNull(botSessionLinks.archivedAt),
        inArray(botSessionLinks.routeKey, rootIds.slice(i, i + 400).map(rootId => agentBotActivityRouteKey(sessionId, rootId)))));
    owner.assertCurrent();
    for (const link of links) {
      const root = parseAgentBotActivityRouteKey(link.route);
      if (root) lanes.set(root.rootClientId, link.id);
    }
  }
  const requestedActivitySet = new Set(requestedActivities);
  const requestedInputSet = new Set(target?.context?.inputs ?? []);
  return { sessionId, goal: target?.new?.goal, quote, turns,
    messages: selectedMessages.flatMap(id => {
      const row = rows.get(id);
      if (!row || (row.role !== 'user' && row.role !== 'assistant')) return [];
      const meta = readParallelBuddyMeta(row.meta);
      const attachments = readAgentBotInputBody(row.content).duplexAttachments?.map(({ id, name, url }) => ({ id, name, url }));
      if (row.role === 'user' && meta?.targets && meta.targets.length > 1 && !requestedInputSet.has(id)) {
        const matched = meta.targets.filter(entry => requestedActivitySet.has(entry.rootId));
        if (matched.length > 0) {
          return matched.map(entry => ({
            id,
            role: 'user' as const,
            createdAt: row.createdAt,
            text: entry.part?.trim() || extractPlainText(row.content),
            rootId: entry.rootId,
            attachments,
          }));
        }
      }
      return [{ id, role: row.role, createdAt: row.createdAt, text: extractPlainText(row.content),
        rootId: meta?.rootId,
        attachments }];
    }),
    sources: rootIds.map(rootId => ({
      rootId,
      sessionId: lanes.get(rootId),
      ...input.sourceSnapshots?.get(rootId),
    })) };
}
