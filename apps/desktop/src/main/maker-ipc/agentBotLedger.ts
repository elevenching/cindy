import { assignmentEvidence } from './agentBotAssignment.js';
import { bindUserQuotes, InvalidUserQuote } from './agentBotUserQuotesCore.js';
import { routingHistoryLimit, routingWindowEnabled } from './agentBotRoutingWindow.js';
import { createHash } from 'node:crypto';
import { isSyntheticTriggerContent } from '@cindy/maker-shared/synthetic-trigger';
import { and, desc, eq, gt, inArray, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import { parseAgentBotActivityRouteKey, agentBotActivityRouteKey } from '../../shared/botDmThread.js';
import {
  parallelBuddyTarget, parallelBuddyTargets, readParallelBuddyMeta, summarizeParallelBuddyTargets,
  type AgentBotInputTarget, type AgentBotReceiptSource, type AgentBotTextRef, type ParallelBuddyMeta,
} from '../../shared/buddyParallelDm.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { alias } from 'drizzle-orm/sqlite-core';
import { AGENT_BOT_AUTOMATIC_ROUNDS, AGENT_BOT_AUTOMATIC_TURNS } from './agentBotCollaboration.js';
import { answeredAsyncQuestionRequestId } from '@cindy/maker-shared/interaction';
import { isAgentBotActivityInputId } from '../../shared/agentBotActivities.js';
import { BUDDY_ACTIVITY_CHECKPOINT_PREFIX, BUDDY_ACTIVITY_ROW_PREFIX, isBuddyActivityCheckpoint } from '../../shared/buddyActivity.js';
import { botDelegations, botProfiles, botSessionLinks, messages, sessions } from '../localDb/schema.js';
import {
  agentBotMaterialScope,
  agentBotQuoteFiles,
  describeAgentBotAttachments,
  readAgentBotInputBody,
  scopedAgentBotQuote,
  selectAgentBotAttachments,
  selectAgentBotAttachmentsFromSources,
} from './agentBotAttachments.js';
import type { AgentBotBackground, AgentBotBackgroundSource } from './agentBotActivityPolicy.js';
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

export const deliveryScopes = sql`json_each(json_insert(coalesce(json_extract(${duplexMetaJson},
  '$.buddyParallel.coveredGoals'), '[]'), '$[#]', json_object('rootId', json_extract(${duplexMetaJson}, '$.buddyParallel.rootId'),
  'inputIds', json_extract(${duplexMetaJson}, '$.buddyParallel.inputIds')))) as delivery_scope`;
export const deliveryRoot = sql<string>`json_extract(delivery_scope.value, '$.rootId')`;
export const deliveryInputs = sql`json_each(delivery_scope.value, '$.inputIds') as delivery_input`;
export const deliveryInput = sql<string>`delivery_input.value`;

export async function resolveAgentBotQuoteChain(
  startId: string | undefined,
  read: (id: string) => Promise<{
    role: string;
    quoteId?: string | null;
    replyId?: string | null;
  } | undefined>,
) {
  if (!startId) return [];
  const pending = [startId];
  const seen = new Set<string>();
  const chain: string[] = [];
  while (pending.length) {
    const id = pending.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    chain.push(id);
    const row = await read(id);
    if (!row) continue;
    const linked = row.role === 'user'
      ? [row.quoteId, row.replyId]
      : [row.replyId, row.quoteId];
    for (const linkedId of linked) {
      if (linkedId && !seen.has(linkedId)) pending.push(linkedId);
    }
  }
  return chain;
}

export function deliveryCovers(rootId: string, inputId: string) {
  return sql`exists (select 1 from ${deliveryScopes} join ${deliveryInputs}
    where ${deliveryRoot} = ${rootId} and ${deliveryInput} = ${inputId})`;
}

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

export async function readAgentBotActivityQuestionSource(owner: Ledger, laneId: string, questionId: string | undefined, requestId: string) {
  const findQuestion = (id: string | undefined, request: string) => owner.db.select({ source: sql<string | null>`json_extract(${duplexMetaJson}, '$.replyToClientId')`,
    routeKey: botSessionLinks.routeKey, botId: botSessionLinks.botId })
    .from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(and(eq(messages.sessionId, laneId), id ? eq(messages.clientId, id) : undefined, eq(messages.role, 'ask_user'),
      eq(sessions.status, 'active'), isNull(sessions.remoteHostId), isNull(sessions.agentDeviceId), isNull(messages.rewindAt),
      eq(botSessionLinks.role, 'thread'), isNull(botSessionLinks.archivedAt),
      sql`(${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt})`,
      sql`json_extract(case when json_valid(${messages.content}) then ${messages.content} end, '$.requestId') = ${request}`)).limit(2);
  const found = await findQuestion(questionId, requestId);
  const question = found.length === 1 ? found[0] : undefined;
  owner.assertCurrent();
  const route = question && parseAgentBotActivityRouteKey(question.routeKey);
  if (!route || !question) return;
  let source = question.source;
  const seen = new Set([requestId]);
  while (source) {
    const previous = answeredAsyncQuestionRequestId(source);
    if (!previous) break;
    if (seen.has(previous)) return;
    seen.add(previous);
    const prior = await findQuestion(undefined, previous);
    owner.assertCurrent();
    if (prior.length !== 1 || !prior[0] || prior[0].routeKey !== question.routeKey || prior[0].botId !== question.botId) return;
    source = prior[0].source;
  }
  if (typeof source !== 'string' || !source) return;
  const prefix = 'agent-bot-activity-input:';
  let assignmentId = source;
  let executionId: string | undefined;
  if (!source.startsWith(prefix)) {
    if (isAgentBotActivityInputId(source)) {
      const root = await readAgentBotActivityRoot(owner.db, route.rootSessionId, route.rootClientId);
      owner.assertCurrent();
      if (!root) return;
      assignmentId = prefix + root.clientId;
    } else {
      const formal = isBuddyActivityCheckpoint(source);
      const context = sql`case when json_valid(${botDelegations.contextRefsJson}) then ${botDelegations.contextRefsJson} end`;
      const receipt = formal ? sql`json_extract(${duplexMetaJson}, '$.botTaskCoordinationInput')`
        : sql`json_extract(${duplexMetaJson}, '$.origin')`;
      const sender = sql`json_extract(${receipt}, '$.senderSessionId')`;
      const [checkpoint] = await owner.db.select({
        execution: botDelegations.childSessionId,
        ownerInput: sql<string | null>`json_extract(${context}, '$.duplex.inputIds[#-1]')`,
      }).from(messages)
        .innerJoin(botDelegations, eq(botDelegations.id, sql`${BUDDY_ACTIVITY_ROW_PREFIX} || ${sender}`))
        .where(and(eq(messages.sessionId, laneId), eq(messages.clientId, source), eq(messages.role, 'user'),
          isNull(messages.rewindAt), eq(botDelegations.parentSessionId, route.rootSessionId),
          eq(botDelegations.requestingBotId, question.botId),
          eq(botDelegations.childSessionId, sender),
          formal ? sql`${botDelegations.id} = json_extract(${receipt}, '$.delegationId')
            and ${botDelegations.runSequence} = json_extract(${receipt}, '$.runSequence')
            and ${source} = ${BUDDY_ACTIVITY_CHECKPOINT_PREFIX} || ${sender} || ':' || ${botDelegations.runSequence}`
            : sql`json_extract(${receipt}, '$.kind') = 'session'`,
          sql`json_extract(${context}, '$.duplex.rootId') = ${route.rootClientId}
            and json_extract(${context}, '$.duplex.laneSessionId') = ${laneId}`)).limit(1);
      owner.assertCurrent();
      if (!checkpoint?.execution && formal) return;
      if (checkpoint?.execution) {
        executionId = checkpoint.execution;
        const ownerInput = checkpoint.ownerInput ?? (await readAgentBotActivityRoot(owner.db, route.rootSessionId, route.rootClientId))?.clientId;
        owner.assertCurrent();
        if (!ownerInput) return;
        assignmentId = prefix + ownerInput;
      }
    }
  }
  const [input] = await owner.db.select({ id: messages.clientId }).from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(botSessionLinks, and(eq(botSessionLinks.sessionId, sessions.id), eq(botSessionLinks.botId, question.botId),
      eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt)))
    .innerJoin(duplexTargets, eq(duplexRoot, route.rootClientId))
    .where(and(eq(messages.sessionId, route.rootSessionId), eq(messages.role, 'user'), isNull(messages.rewindAt),
      eq(sessions.status, 'active'), duplexSurface,
      sql`(${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt})`,
      sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null`,
      sql`('agent-bot-activity-input:' || ${messages.clientId} = ${assignmentId}
        or json_extract(duplex_target.value, '$.startupContinuationId') = ${assignmentId})`)).limit(1);
  owner.assertCurrent();
  if (!input?.id) return;
  return { ...route, botId: question.botId, ownerInputId: input.id, assignmentId, executionId };
}

export async function readAgentBotActivityRoot(db: Ledger['db'], sessionId: string, rootId: string) {
  const [row] = await db.select({ clientId: messages.clientId, content: messages.content, agentMeta: messages.agentMeta, createdAt: messages.createdAt })
    .from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(duplexTargets, eq(duplexRoot, rootId))
    .where(and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt), eq(messages.role, 'user'),
      eq(messages.clientId, duplexRootInput), eq(sessions.status, 'active'),
      /^activity-[a-f0-9]{40}$/.test(rootId) ? undefined : eq(messages.clientId, rootId),
      sql`(${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt})`,
      duplexSurface, sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null
        and json_extract(${duplexMetaJson}, '$.buddyParallel.systemEvent') is null
        and coalesce(json_extract(${duplexMetaJson}, '$.buddyParallel.routingOutcome'), '') <> 'classifying'`, sql`${duplexState} <> 'accepted'`)).limit(1);
  const target = parallelBuddyTarget(readParallelBuddyMeta(row?.agentMeta), rootId);
  return row?.clientId && target ? { ...row, clientId: row.clientId, target } : undefined;
}

export function agentBotPublicationId(rootId: string, turnId: string, postKey: string): string {
  return 'agent-bot-publication:' + createHash('sha256').update(JSON.stringify([rootId, turnId, postKey])).digest('hex');
}

function isMainChatAnswer(id: string, replyTo: string | null) {
  return Boolean(replyTo && (id === agentBotPublicationId(replyTo, replyTo, 'reply')
    || id === agentBotPublicationId(replyTo, replyTo, 'decision-request')));
}

export function agentBotEvidenceTurnId(rootId: string, inputId: string, purpose: 'review' | 'reply') {
  return 'agent-bot-activity-evidence:' + agentBotPublicationId(rootId, inputId, purpose);
}

export async function readActivityTurnPosts(owner: Ledger, sessionId: string, rootId: string, turnId: string) {
  const formalDelivery = sql`${messages.clientId} like 'buddy-activity:result:%'
    and json_extract(${duplexMetaJson}, '$.buddyParallel.messageKind') = 'delivery'
    and json_extract(${duplexMetaJson}, '$.turnCompleted') = 1
    and coalesce(json_extract(${duplexMetaJson}, '$.botPrivateReply'), 0) = 0`;
  const rows = await owner.db.select({ content: messages.content,
    messageKind: sql<string | null>`json_extract(${duplexMetaJson}, '$.buddyParallel.messageKind')`,
    formalDelivery: sql<number>`case when ${formalDelivery} then 1 else 0 end`,
  }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'assistant'), isNull(messages.rewindAt),
      duplexSurface, sql`json_extract(${duplexMetaJson}, '$.buddyParallel.rootId') = ${rootId}
        and json_extract(${duplexMetaJson}, '$.buddyParallel.turnId') = ${turnId}
        and (json_extract(${duplexMetaJson}, '$.buddyParallel.origin') = 'activity_post' or (${formalDelivery}))`));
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

export function failAgentBotRouting(meta: ParallelBuddyMeta, failure: NonNullable<ParallelBuddyMeta['routingFailure']>) {
  if (meta.state !== 'accepted' || meta.targets || meta.receipt || meta.systemEvent) return;
  return { ...meta, state: 'failed' as const, targets: [], routingOutcome: undefined, routingFailure: failure };
}

export function retryAgentBotRouting(meta: ParallelBuddyMeta, failureId: string) {
  if (meta.state !== 'failed' || meta.targets?.length !== 0 || meta.receipt || meta.systemEvent
    || meta.routingFailure?.id !== failureId) return;
  const { routingFailure, targets, failureReason, ...input } = meta;
  return { ...input, state: 'accepted' as const, routingOutcome: 'classifying' as const };
}

export function patchAgentBotTarget(meta: ParallelBuddyMeta, rootId: string,
  patch: Partial<Pick<AgentBotInputTarget, 'intent' | 'afterDelivery' | 'afterDeliveryPending' | 'afterDeliveryPermission' | 'afterDeliveryWoken' | 'replyKind' | 'coveredInputIds' | 'pendingControl' | 'state' | 'failureReason' | 'pausedAtStartup' | 'startupContinuationId' | 'delegated' | 'executionAction' | 'silent' | 'deliveredToActivity'>>,
  retryFrom?: 'failed' | 'interrupted',
): ParallelBuddyMeta | undefined {
  const target = parallelBuddyTarget(meta, rootId);
  const deliveryQuestion = target?.state === 'completed' && target.afterDelivery === 'closeout' && patch.pendingControl?.retain
    && !target.pendingControl && Object.keys(patch).length === 1;
  const clearCloseout = target?.afterDeliveryPending && Object.hasOwn(patch, 'afterDeliveryPending')
    && patch.afterDeliveryPending === undefined && Object.keys(patch).length === 1;
  const terminalReopen = target?.state === 'completed' && patch.state === 'failed'
    && Object.keys(patch).length === 1;
  const reopenedForWork = (target?.state === 'completed' || target?.state === 'failed' || target?.state === 'interrupted')
    && patch.state === 'running' && Object.keys(patch).length === 1;
  const wakeMarker = Object.hasOwn(patch, 'afterDeliveryWoken')
    && Object.keys(patch).every(key => key === 'afterDeliveryWoken' || key === 'state');
  if (!target || (retryFrom ? target.state !== retryFrom
    : !deliveryQuestion && !clearCloseout && !terminalReopen && !reopenedForWork && !wakeMarker
      && target.state !== 'accepted' && target.state !== 'running')) return;
  const applyPatch = <T extends { failureReason?: string }>(entry: T): T => {
    const next = { ...entry, ...patch };
    if (patch.state && patch.state !== 'failed') delete next.failureReason;
    else if (patch.state === 'failed' && patch.failureReason === undefined) delete next.failureReason;
    return next;
  };
  if (!meta.targets) {
    return { ...applyPatch(meta),
      ...(meta.surface === 'agent-duplex' && meta.state === 'accepted'
        && (patch.state === 'failed' || patch.state === 'interrupted')
        && { targets: [], routingOutcome: undefined }) };
  }
  const targets = meta.targets.map(entry => entry.rootId === rootId ? applyPatch(entry) : entry);
  const next = { ...meta, targets, state: summarizeParallelBuddyTargets(targets) };
  if (patch.state && patch.state !== 'failed') delete next.failureReason;
  else if (patch.state === 'failed' && patch.failureReason === undefined) delete next.failureReason;
  return next;
}

export async function settleAgentBotExecutionTarget(
  owner: Parameters<typeof updateAgentBotInput>[0],
  input: { parent: string; rootId: string; inputId: string; resume: boolean },
  executions: readonly { conclusion?: string; view: { phase: string } }[],
  wakeCloseout: () => void,
): Promise<boolean> {
  if (!executions.length) return false;
  const active = executions.some(project => !project.conclusion && project.view.phase !== 'failed');
  if (active !== input.resume) return false;
  const state = input.resume ? 'running' : executions.some(project => project.view.phase === 'failed') ? 'failed' : 'completed';
  let closeoutPending = false;
  const updated = await updateAgentBotInput(owner, input.parent, input.inputId, meta => {
    const target = parallelBuddyTarget(meta, input.rootId);
    const wake = !input.resume && Boolean(target?.afterDelivery) && !meta.receipt && !meta.systemEvent
      && !target?.afterDeliveryWoken;
    closeoutPending = wake;
    if (!wake) return patchAgentBotTarget(meta, input.rootId, { state }, input.resume ? 'failed' : undefined);
    return patchAgentBotTarget(meta, input.rootId, { state, afterDeliveryWoken: true }, input.resume ? 'failed' : undefined)
      ?? patchAgentBotTarget(meta, input.rootId, { afterDeliveryWoken: true });
  });
  if (closeoutPending) wakeCloseout();
  return updated;
}

export async function readAgentBotControlSource(
  owner: Ledger, sessionId: string, clearedAt: number | null, inputId: string, roots: readonly string[],
  delivered?: { permissionMode: string | null; verifiedReports?: boolean },
) {
  const position = sql<number>`${messages}.rowid`;
  const visible = and(visibleMessageFilter(sessionId, clearedAt), duplexSurface, eq(messages.role, 'user'),
    sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null
      and json_extract(${duplexMetaJson}, '$.buddyParallel.systemEvent') is null`);
  const [row] = await owner.db.select({ position, content: messages.content, meta: messages.agentMeta })
    .from(messages).where(and(visible, eq(messages.clientId, inputId))).limit(1);
  owner.assertCurrent();
  const binding = readParallelBuddyMeta(row?.meta);
  if (!row || !binding || !roots.length) return;
  const target = roots.length === 1 ? parallelBuddyTarget(binding, roots[0]!) : undefined;
  if (delivered) {
    if (!target?.afterDelivery || target.intent || target.followUp?.state === 'paused' || target.followUp?.state === 'unconfirmed'
      || (target.state !== 'completed' && !(delivered.verifiedReports && target.state === 'failed' && target.afterDeliveryPending))
      || target.afterDeliveryPermission !== delivered.permissionMode) return;
  } else if (!['accepted', 'running'].includes(binding.state)
    || binding.targets && roots.some(id => parallelBuddyTarget(binding, id)?.state !== 'running')) return;
  const pinned = readAgentBotInputBody(row.content).activityRootId;
  if (pinned && (roots.length !== 1 || roots[0] !== pinned)) return;
  const compatibleArchive = delivered && target?.afterDeliveryPending && target.afterDelivery === 'closeout_and_archive'
    ? sql`coalesce(${duplexState} = 'failed'
        and json_extract(duplex_target.value, '$.intent') = 'archive_only'
        and json_extract(duplex_target.value, '$.failureReason') = 'closeout_required'
        and json_extract(duplex_target.value, '$.pendingControl') is null
        and json_extract(duplex_target.value, '$.afterDelivery') is null, 0)`
    : sql`0`;
  const [later] = await owner.db.select({ id: messages.clientId }).from(messages)
    .where(and(visible, gt(position, row.position), or(
      sql`json_extract(${duplexMetaJson}, '$.buddyParallel.state') = 'accepted'`,
      sql`exists (select 1 from ${duplexTargets} where ${inArray(duplexRoot, [...roots])} and not (${compatibleArchive}))`))).limit(1);
  owner.assertCurrent();
  if (later) return;
  if (delivered && target) return { text: extractPlainText(row.content), pinned, target };
  const [prior] = roots.length === 1 ? await owner.db.select({ id: messages.clientId, meta: messages.agentMeta })
    .from(messages).innerJoin(duplexTargets, eq(duplexRoot, roots[0]!))
    .where(and(visible, sql`${position} < ${row.position}`)).orderBy(desc(position)).limit(1) : [];
  owner.assertCurrent();
  const question = prior?.id ? parallelBuddyTarget(readParallelBuddyMeta(prior.meta), roots[0]!)?.pendingControl : undefined;
  const quoteId = readAgentBotInputBody(row.content).replyQuote?.clientId;
  const pending = question && question.expiresAt > Date.now() && (!quoteId || quoteId === question.publicationId)
    ? question : undefined;
  if (pending) {
    const [post] = await owner.db.select({ content: messages.content }).from(messages)
      .where(and(visibleMessageFilter(sessionId, clearedAt), duplexSurface, eq(messages.role, 'assistant'),
        eq(messages.clientId, pending.publicationId), sql`json_extract(${duplexMetaJson}, '$.buddyParallel.rootId') = ${roots[0]!}
          and json_extract(${duplexMetaJson}, '$.turnCompleted') = 1 and ${position} < ${row.position}`)).limit(1);
    owner.assertCurrent();
    if (post) return { text: extractPlainText(row.content), pinned, pending, question: extractPlainText(post.content), quoteId };
  }
  return { text: extractPlainText(row.content), pinned, quoteId };
}

export async function readAgentBotCloseoutMaterial(
  owner: Ledger, scope: { sessionId: string; botId: string; clearedAt: number | null; inputId: string; rootId: string },
) {
  const { sessionId, clearedAt, inputId, rootId } = scope;
  const read = async (id: string) => {
    const [row] = await owner.db.select({
      content: messages.content, meta: messages.agentMeta, createdAt: messages.createdAt, role: messages.role,
    }).from(messages).where(and(visibleMessageFilter(sessionId, clearedAt), duplexSurface, eq(messages.clientId, id))).limit(1);
    owner.assertCurrent();
    return row;
  };
  const source = await read(inputId);
  const binding = readParallelBuddyMeta(source?.meta);
  const target = parallelBuddyTarget(binding, rootId);
  if (source?.role !== 'user' || !binding || !target || binding.receipt || binding.systemEvent) return;
  const material = agentBotMaterialScope(binding, target);
  const quoteId = material.readQuote ? readAgentBotInputBody(source.content).replyQuote?.clientId : undefined;
  const quote = quoteId ? await read(quoteId) : undefined;
  const quoteBinding = readParallelBuddyMeta(quote?.meta);
  const quoteScope = quote?.role === 'user' ? scopedAgentBotQuote(quoteBinding, target) : {};
  if (material.readQuote && (!quote || !quoteScope)) return;
  const historicalIds = [...new Set(Object.values(target.attachmentSources ?? {}).filter(id => id !== inputId))];
  const historicalByMessageId = new Map<string, string | undefined>();
  if (historicalIds.length) {
    const historicalRows = await owner.db.select({ id: messages.clientId, content: messages.content, role: messages.role })
      .from(messages)
      .where(and(visibleMessageFilter(sessionId, clearedAt), duplexSurface, eq(messages.role, 'user'),
        inArray(messages.clientId, historicalIds)));
    owner.assertCurrent();
    for (const item of historicalRows) {
      if (item.id) historicalByMessageId.set(item.id, item.content);
    }
  }
  const resolved = selectAgentBotAttachmentsFromSources({
    currentContent: source.content,
    currentInputId: inputId,
    quoteContent: quote?.content,
    quoteMeta: quoteBinding,
    historicalByMessageId,
  }, target, binding);
  if (resolved.missingIds.length > 0) return;
  const files = resolved.files;
  const background = await readAgentBotBackground(owner, {
    sessionId, botId: scope.botId, clearedAt, target, inputId,
    ...(material.useQuote && quoteId && quote && {
      quote: { id: quoteId, createdAt: quote.createdAt, text: quoteScope?.part || extractPlainText(quote.content) },
    }),
  });
  const original = extractPlainText(source.content);
  const mixed = (binding?.targets?.length ?? 0) > 1;
  const authoredText = resolveAgentBotTargetText(target, original, mixed);
  const directRequest = !mixed && !binding.receipt && !binding.systemEvent && !target.sharedRequest
    && original.trim() === authoredText?.trim() ? original.trim() : undefined;
  return { files, background, authoredText, directRequest };
}

export function resolveAgentBotTargetText(
  target: Pick<AgentBotInputTarget, 'instruction' | 'part' | 'sharedRequest' | 'intent'>,
  original: string,
  mixed: boolean,
): string | undefined {
  if (typeof target.instruction === 'string') {
    const trimmed = target.instruction.trim();
    return trimmed || undefined;
  }
  if (target.part !== undefined) {
    return original.includes(target.part) && target.part.trim() ? target.part : undefined;
  }
  if (target.sharedRequest || target.intent || !mixed) {
    return original;
  }
  return undefined;
}

export function directContinuationText(
  target: AgentBotInputTarget,
  original: string,
  inputId: string,
  childSessionId: string,
  options?: { mixed?: boolean },
) {
  const direct = target.directSession;
  if (!direct || target.intent || target.afterDelivery || target.new
    || !('current' in direct ? direct.current === true : 'sessionId' in direct && direct.sessionId === childSessionId)) return;
  const part = resolveAgentBotTargetText(target, original, Boolean(options?.mixed));
  if (!part?.trim()) return;
  const clauses = [part];
  for (const ref of target.context?.constraints ?? []) {
    if (ref.inputId !== inputId || !Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end)
      || ref.start < 0 || ref.start >= ref.end || ref.end > original.length) return;
    clauses.push(original.slice(ref.start, ref.end));
  }
  return clauses.join('\n');
}

export async function readAgentBotContinuationOwnerText(owner: Ledger, scope: {
  parentSessionId: string; rootId: string; sourceClientId: string; permissionMode: string | null; clearedAt: number | null;
  childSessionId?: string;
}) {
  const { parentSessionId, rootId, sourceClientId, clearedAt } = scope;
  const [row] = await owner.db.select({ content: messages.content, meta: messages.agentMeta })
    .from(messages).where(and(visibleMessageFilter(parentSessionId, clearedAt), duplexSurface,
      eq(messages.clientId, sourceClientId), eq(messages.role, 'user'))).limit(1);
  owner.assertCurrent();
  const binding = readParallelBuddyMeta(row?.meta);
  const target = parallelBuddyTarget(binding, rootId);
  if (!row || !target || binding?.receipt || binding?.systemEvent
    || (target.state !== 'running' && target.state !== 'completed')) return;
  const original = extractPlainText(row.content);
  const mixed = (binding?.targets?.length ?? 0) > 1;
  if (target.directSession && scope.childSessionId && !target.intent && !target.afterDelivery) {
    return directContinuationText(target, original, sourceClientId, scope.childSessionId, { mixed });
  }
  const explicitCloseout = target.intent === 'closeout' || target.intent === 'closeout_only';
  if (!explicitCloseout && (!target.afterDelivery || target.afterDeliveryPermission !== scope.permissionMode)) return;
  if (!original.trim()) return;
  return resolveAgentBotTargetText(target, original, mixed);
}

export async function readAgentBotGoalVersion(
  owner: Ledger, sessionId: string, rootId: string, at?: number, coveredInputs?: readonly string[],
) {
  const position = sql<number>`${messages}.rowid`;
  const [latest] = await owner.db.select({
    id: messages.clientId,
    manualClosedAt: sql<number | null>`json_extract(duplex_target.value, '$.manualClosedAt')`,
    intent: sql<string | null>`json_extract(duplex_target.value, '$.intent')`,
  }).from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(duplexTargets, eq(duplexRoot, rootId))
    .where(and(visibleMessageFilter(sessionId, null), eq(sessions.status, 'active'), eq(messages.role, 'user'),
      or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)), duplexSurface,
      sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null
        and json_extract(${duplexMetaJson}, '$.buddyParallel.systemEvent') is null`,
      at === undefined ? undefined : lte(position, at),
      coveredInputs?.length ? inArray(messages.clientId, coveredInputs) : undefined))
    .orderBy(desc(position)).limit(1);
  owner.assertCurrent();
  return latest;
}

export async function isAgentBotReceiptCurrent(owner: Ledger, sessionId: string, receipt: AgentBotReceiptSource) {
  if (!receipt.ownerInputId || !receipt.sourceInputId || !receipt.originRootId || receipt.observeOnly) return false;
  const source = await readAgentBotGoalVersion(owner, sessionId, receipt.rootId);
  if (source?.id !== receipt.sourceInputId || source.manualClosedAt || source.intent === 'cancel') return false;
  if (receipt.rootId === receipt.originRootId) return source.id === receipt.ownerInputId;
  const origin = await readAgentBotGoalVersion(owner, sessionId, receipt.originRootId);
  return origin?.id === receipt.ownerInputId && !origin.manualClosedAt && origin.intent !== 'cancel';
}

export async function listAgentBotUnobservedPublications(owner: Ledger) {
  const input = alias(messages, 'agent_bot_receipt_input');
  const receiptId = sql<string>`json_extract(${duplexMetaJson}, '$.buddyParallel.routeReceipt')`;
  const rows = await owner.db.select({ parent: messages.sessionId, publication: messages.clientId }).from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(eq(messages.role, 'assistant'), isNull(messages.rewindAt), eq(sessions.status, 'active'),
      or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)), duplexSurface,
      sql`coalesce(json_extract(${duplexMetaJson}, '$.botPrivateReply'), 0) = 0
        and ${receiptId} is not null and not exists (select 1 from ${messages} as agent_bot_receipt_input
        where ${input.sessionId} = ${messages.sessionId} and ${input.clientId} = ${receiptId})`))
    .orderBy(sql`${messages}.rowid`).limit(64);
  owner.assertCurrent();
  return rows;
}

export async function readAgentBotDiscussionModel(owner: Ledger, input: {
  botId: string;
  sessionId: string;
  rootId: string;
  inputId: string;
  continuationId?: string;
}) {
  const source = input.continuationId ?? 'agent-bot-activity-input:' + input.inputId;
  const [row] = await owner.db.select({ model: sql<unknown>`json_extract(${duplexMetaJson}, '$.turnUsageDetails.model')` })
    .from(botSessionLinks).innerJoin(sessions, eq(botSessionLinks.sessionId, sessions.id))
    .innerJoin(messages, eq(messages.sessionId, sessions.id))
    .where(and(eq(botSessionLinks.botId, input.botId), eq(botSessionLinks.role, 'thread'),
      eq(botSessionLinks.routeKey, agentBotActivityRouteKey(input.sessionId, input.rootId)),
      isNull(botSessionLinks.archivedAt), eq(sessions.status, 'active'), isNull(messages.rewindAt),
      eq(messages.role, 'assistant'), sql`(${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt})
        and json_extract(${duplexMetaJson}, '$.replyToClientId') = ${source}
        and json_extract(${duplexMetaJson}, '$.turnCompleted') = 1`))
    .orderBy(desc(sql`${messages}.rowid`)).limit(1);
  owner.assertCurrent();
  return typeof row?.model === 'string' && /^[a-z0-9][a-z0-9._:/@-]{0,159}$/i.test(row.model) ? row.model : undefined;
}

export async function readAgentBotRelayedEvidence(owner: Ledger, sessionId: string, rootId: string, inputId: string,
  chain?: { version: string; receiver: string }) {
  const source = alias(messages, 'agent_bot_receipt_source');
  const sourceMeta = sql`case when json_valid(${source.agentMeta}) then ${source.agentMeta} end`;
  const rows = await owner.db.select({ id: source.clientId, content: source.content, meta: messages.agentMeta }).from(messages)
    .innerJoin(duplexTargets, eq(duplexRoot, rootId))
    .innerJoin(source, and(eq(source.sessionId, messages.sessionId), eq(source.role, 'assistant'), isNull(source.rewindAt),
      eq(source.clientId, sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt.messageId')`)))
    .where(and(visibleMessageFilter(sessionId, null), duplexSurface, eq(messages.role, 'user'),
      eq(duplexState, 'completed'), sql`json_extract(duplex_target.value, '$.deliveredToActivity') = 1`,
      chain ? sql`json_extract(duplex_target.value, '$.receiptTargetInputId') = ${chain.version}
        and json_extract(${duplexMetaJson}, '$.buddyParallel.receipt.ownerInputId') = ${chain.version}
        and json_extract(${duplexMetaJson}, '$.buddyParallel.receipt.sourceInputId') = ${chain.version}
        and json_extract(${sourceMeta}, '$.buddyParallel.rootId') = json_extract(${duplexMetaJson}, '$.buddyParallel.receipt.rootId')
        and json_extract(${sourceMeta}, '$.buddyParallel.rootId') <> ${chain.receiver}
        and json_extract(${sourceMeta}, '$.turnCompleted') = 1
        and coalesce(json_extract(${sourceMeta}, '$.botPrivateReply'), 0) = 0` : undefined,
      sql`${messages}.rowid < (select ${source}.rowid from ${messages} as agent_bot_receipt_source
        where ${source.sessionId} = ${sessionId} and ${source.clientId} = ${inputId})`))
    .orderBy(desc(sql`${messages}.rowid`)).limit(6);
  owner.assertCurrent();
  const evidence = [];
  for (const row of rows.reverse()) {
    const receipt = readParallelBuddyMeta(row.meta)?.receipt;
    if (chain && (!receipt || !await isAgentBotReceiptCurrent(owner, sessionId, receipt))) continue;
    evidence.push({ messageId: row.id, sourceActivityId: receipt?.rootId, text: extractPlainText(row.content).slice(0, 1600) });
  }
  return evidence;
}

export async function reserveAgentBotAutomaticTurns(
  owner: Ledger & { client: DbClient }, sessionId: string, inputId: string, turnIds: readonly string[], depth: number,
  purpose: 'relay' | 'summary' = 'relay',
) {
  const limit = purpose === 'summary' ? 1 : AGENT_BOT_AUTOMATIC_TURNS;
  if (!turnIds.length || depth > AGENT_BOT_AUTOMATIC_ROUNDS || turnIds.length > limit) return false;
  const path = purpose === 'summary' ? '$.agentBotAutomaticSummary' : '$.agentBotAutomaticTurns';
  const reserved = sql`select value as turnId from json_each(${duplexMetaJson}, ${path})
    union select value as turnId from json_each(${JSON.stringify(turnIds)})`;
  const [row] = await drizzleForWrite(owner.client, owner.assertCurrent).update(messages)
    .set({ agentMeta: sql`json_set(${duplexMetaJson}, ${path}, json((select json_group_array(turnId) from (${reserved}))))` })
    .where(and(visibleMessageFilter(sessionId, null), eq(messages.clientId, inputId), eq(messages.role, 'user'), duplexSurface,
      sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null
        and json_extract(${duplexMetaJson}, '$.buddyParallel.systemEvent') is null`,
      sql`(select count(*) from (${reserved})) <= ${limit}`))
    .returning({ id: messages.id });
  owner.assertCurrent();
  return Boolean(row);
}

const mainChatMessage = sql`coalesce(json_extract(${duplexMetaJson}, '$.botPrivateReply'), 0) = 0
  and json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null
  and json_extract(${duplexMetaJson}, '$.buddyParallel.systemEvent') is null
  and json_extract(${duplexMetaJson}, '$.parentToolUseId') is null
  and json_extract(${duplexMetaJson}, '$.systemCardType') is null
  and coalesce(json_extract(${duplexMetaJson}, '$.autoResume'), 0) = 0
  and coalesce(json_extract(${duplexMetaJson}, '$.failedSamplingAttempt'), 0) = 0
  and coalesce(json_extract(${duplexMetaJson}, '$.samplingAttemptPending'), 0) = 0
  and (${messages.role} = 'user' or (${messages.role} = 'assistant'
    and coalesce(json_extract(${duplexMetaJson}, '$.turnCompleted'), 1) = 1
    and coalesce(json_extract(${duplexMetaJson}, '$.assistantPhase'), '') <> 'analysis'))`;
const mainChatId = sql<string>`coalesce(${messages.clientId}, ${messages.id})`;

function userSource(id: string, content: string, meta?: ParallelBuddyMeta) {
  const targets = meta ? parallelBuddyTargets(meta) : [];
  const quotable = meta?.surface === 'agent-duplex' && !meta.systemEvent && !meta.receipt
    && meta.state !== 'accepted' && !isAgentBotActivityInputId(id) && !isSyntheticTriggerContent(content)
    && Boolean(extractPlainText(content).trim());
  return {
    ...(quotable && { quotable: true as const }),
    ...((targets.length > 1 || targets[0]?.part || targets[0]?.instruction) && { parts: targets.map(target => ({
      activityId: target.rootId,
      part: target.instruction?.trim() || target.part,
      conditions: target.context?.constraints?.filter(ref => ref.inputId === id).map(({ start, end }) => ({ start, end })),
    })) }),
  };
}

export async function readAgentBotEventIndex(
  owner: Ledger,
  sessionId: string,
  clearedAt: number | null,
  inputId: string,
  quoteId?: string,
  resolveAttachment?: (url: string) => string,
) {
  const position = sql<number>`${messages}.rowid`;
  const current = owner.db.select({ position }).from(messages)
    .where(and(visibleMessageFilter(sessionId, clearedAt), eq(messages.clientId, inputId))).limit(1);
  const visible = and(visibleMessageFilter(sessionId, clearedAt), lte(position, sql`(${current})`));
  const query = () => owner.db.select({ id: mainChatId, role: messages.role, content: messages.content,
    meta: messages.agentMeta, position, replyTo: sql<string | null>`json_extract(${duplexMetaJson}, '$.replyToClientId')` })
    .from(messages);
  const recent = async () => {
    const page = (before?: number) => query().where(and(visible, mainChatMessage,
      before === undefined ? undefined : sql`${position} < ${before}`)).orderBy(desc(position)).limit(routingHistoryLimit);
    const result: Awaited<ReturnType<typeof page>> = [];
    let before: number | undefined;
    do {
      const rows = await page(before);
      owner.assertCurrent();
      result.push(...rows.filter(row => row.role !== 'user' || readParallelBuddyMeta(row.meta)?.surface === 'agent-duplex'
        || !isSyntheticTriggerContent(row.content)));
      if (rows.length < routingHistoryLimit) break;
      before = rows.at(-1)!.position;
    } while (!routingWindowEnabled || result.length < routingHistoryLimit);
    if (routingWindowEnabled) result.splice(routingHistoryLimit);
    if (quoteId && !result.some(row => row.id === quoteId)) {
      const [quote] = await query().where(and(visible, mainChatMessage, eq(mainChatId, quoteId))).limit(1);
      if (quote && (quote.role !== 'user' || readParallelBuddyMeta(quote.meta)?.surface === 'agent-duplex'
        || !isSyntheticTriggerContent(quote.content))) result.push(quote);
    }
    const quoted = quoteId && result.find(row => row.id === quoteId);
    if (quoted && quoted.role === 'assistant') {
      const ids = new Set(readParallelBuddyMeta(quoted.meta)?.inputIds ?? []);
      if (quoted.replyTo) ids.add(quoted.replyTo);
      const missing = [...ids].filter(id => !result.some(row => row.id === id));
      if (missing.length && missing.length <= 32) {
        const originals = await query().where(and(visible, mainChatMessage, eq(messages.role, 'user'),
          sql`${position} < ${quoted.position}`, inArray(mainChatId, missing)));
        result.push(...originals.filter(row => userSource(row.id, row.content, readParallelBuddyMeta(row.meta)).quotable));
      }
    }
    return result.sort((left, right) => left.position - right.position);
  };
  const [rows, delivered] = await Promise.all([
    recent(),
    owner.db.select({ rootId: duplexRoot, position: sql<number>`max(${position})` }).from(messages)
      .innerJoin(duplexTargets, sql`true`)
      .where(and(visible, duplexSurface, eq(messages.role, 'user'), sql`${messages.clientId} <> ${inputId}`,
        sql`(json_extract(duplex_target.value, '$.deliveredToActivity') = 1 or ${duplexState} = 'completed')`))
      .groupBy(duplexRoot),
  ]);
  owner.assertCurrent();
  const watermarks = new Map(delivered.map(entry => [entry.rootId, entry.position]));
  const userIds = new Set(rows.filter(row => row.role === 'user').map(row => row.id));
  const indexed = await Promise.all(rows.map(async row => {
    const meta = readParallelBuddyMeta(row.meta);
    if (!row.id || (row.role !== 'user' && row.role !== 'assistant')) return [];
    const targets = meta?.surface === 'agent-duplex' ? parallelBuddyTargets(meta).filter(target => target.state !== 'accepted') : [];
    const confirmations = targets.flatMap(target => target.pendingControl && target.pendingControl.expiresAt > Date.now()
      ? [{ id: target.pendingControl.publicationId,
      activityId: target.rootId, action: target.pendingControl.action, retain: target.pendingControl.retain }] : []);
    const body = row.role === 'user' ? readAgentBotInputBody(row.content) : undefined;
    const attachmentNames = body?.duplexAttachments?.map(file => file.name);
    const attachments = resolveAttachment && row.role === 'user' && meta?.surface === 'agent-duplex' && body?.duplexAttachments?.length
      ? await describeAgentBotAttachments(row.content, 'input', resolveAttachment)
      : undefined;
    const replyToClientId = body?.replyQuote?.clientId ?? row.replyTo;
    const text = extractPlainText(row.content) || attachmentNames?.join(', ') || '';
    return [{ id: row.id, role: row.role, position: row.position, rootIds: targets.map(target => target.rootId), text,
      ...(row.role === 'assistant' && replyToClientId && userIds.has(replyToClientId) && { answersUserId: replyToClientId }),
      ...(row.role === 'assistant' && !meta && !isMainChatAnswer(row.id, row.replyTo) && { mainChatAnswer: false }),
      ...(row.role === 'user' && userSource(row.id, row.content, meta)),
      ...(confirmations.length && { confirmations }),
      ...(replyToClientId && { replyToClientId }),
      ...(attachmentNames?.length && { attachmentNames }),
      ...(attachments?.length && { attachments }) }] satisfies AgentBotRoutingMessage[];
  }));
  owner.assertCurrent();
  const indexedFlat = indexed.flat();
  const legacyVisibleIds = async () => {
    const ids = await owner.db.select({ id: mainChatId }).from(messages).where(and(visible, mainChatMessage));
    owner.assertCurrent();
    return new Set(ids.map(row => row.id));
  };
  const lookupMessages = async (filter: { id: string } | { query: string }) => {
    owner.assertCurrent();
    const exact = 'id' in filter;
    const found = await owner.db.select({ id: mainChatId, role: messages.role, content: messages.content,
      meta: messages.agentMeta, at: messages.createdAt }).from(messages)
      .where(and(visible, mainChatMessage, sql`${mainChatId} <> ${inputId}`,
        exact ? eq(mainChatId, filter.id) : sql`instr(lower(${messages.content}), lower(${filter.query})) > 0`))
      .orderBy(desc(position)).limit(exact ? 1 : 32);
    owner.assertCurrent();
    return found.flatMap(row => {
      if (!row.id || isAgentBotActivityInputId(row.id) || isSyntheticTriggerContent(row.content)) return [];
      const meta = readParallelBuddyMeta(row.meta);
      if (meta?.state === 'accepted') return [];
      const text = extractPlainText(row.content).trim();
      const index = exact ? 0 : text.toLowerCase().indexOf(filter.query.toLowerCase());
      if (!text || index < 0) return [];
      const goal_ids = meta?.surface === 'agent-duplex' ? parallelBuddyTargets(meta).map(item => item.rootId) : [];
      return [{ message_id: row.id, role: row.role, created_at: row.at, goal_ids,
        text: exact ? text : text.slice(Math.max(0, index - 80), index + 180) }];
    }).slice(0, 8);
  };
  return { messages: indexedFlat, watermarks, legacyVisibleIds, lookupMessages,
    turns: indexAgentBotTurns(rows, routingWindowEnabled && rows.length >= routingHistoryLimit) };
}

export function indexAgentBotTurns(rows: readonly {
  id: string | null; role: string; content: string; meta: unknown;
}[], partial = false): AgentBotRoutingTurn[] {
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
    const answer = { answerId: row.id, answerExcerpt: extractPlainText(row.content) };
    for (const scope of [meta, ...meta.coveredGoals ?? []]) {
      for (const inputId of scope.inputIds ?? []) answers.set(key(scope.rootId, inputId), answer);
    }
  }
  return rows.flatMap(row => {
    const meta = readParallelBuddyMeta(row.meta);
    if (row.role !== 'user' || !meta || meta.receipt || !row.id) return [];
    const inputId = row.id;
    const fullText = extractPlainText(row.content) ||
      readAgentBotInputBody(row.content).duplexAttachments?.map(file => file.name).join(', ') || '';
    return parallelBuddyTargets(meta).filter(target => target.state !== 'accepted' && (partial || known.has(target.rootId)))
      .map(target => ({
        rootId: target.rootId,
        inputId,
        ownerText: target.instruction?.trim() || target.part?.trim()
          || ((meta.targets?.length ?? 0) > 1 && !target.sharedRequest ? '' : fullText),
        ...answers.get(key(target.rootId, inputId)),
      }));
  });
}

export async function visibleDuplexGoals(owner: Ledger, sessionId: string, rootId: string) {
  const page = (after: number) => owner.db.select({
    position: sql<number>`${messages}.rowid`, id: messages.clientId, content: messages.content, agentMeta: messages.agentMeta, state: duplexState,
  }).from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(duplexTargets, eq(duplexRoot, rootId))
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'), isNull(messages.rewindAt),
      or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)), duplexSurface,
      sql`${messages}.rowid > ${after}`))
    .orderBy(sql`${messages}.rowid`).limit(128);
  const project = async (rows: Awaited<ReturnType<typeof page>>) => {
    const earlierIds = [...new Set(rows.flatMap(row => {
      const target = parallelBuddyTarget(readParallelBuddyMeta(row.agentMeta), rootId);
      const replaceIds = target?.context?.replaces?.map(ref => ref.inputId) ?? [];
      const attachmentSourceIds = Object.values(target?.attachmentSources ?? {});
      return [...replaceIds, ...attachmentSourceIds];
    }))];
    const earlier = earlierIds.length ? await owner.db.select({
      position: sql<number>`${messages}.rowid`, id: messages.clientId, content: messages.content, meta: messages.agentMeta,
    }).from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'), isNull(messages.rewindAt),
        or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)), duplexSurface,
        inArray(messages.clientId, earlierIds))) : [];
    owner.assertCurrent();
    const previous = new Map(earlier.map(source => [source.id, source]));
    const historicalByMessageId = new Map<string, string | undefined>(
      earlier.flatMap(source => (source.id ? [[source.id, source.content] as const] : [])),
    );
    return rows.flatMap(row => {
      const binding = readParallelBuddyMeta(row.agentMeta);
      const target = parallelBuddyTarget(binding, rootId);
      if (!row.id || !binding || !target || binding.receipt || binding.systemEvent) return [];
      const body = readAgentBotInputBody(row.content);
      const ownerText = extractPlainText(row.content);
      const { attachmentIds, readQuote } = agentBotMaterialScope(binding, target);
      const constraints = (target.context?.constraints ?? []).map(ref => {
        const prior = previous.get(ref.inputId);
        const origin = readParallelBuddyMeta(prior?.meta);
        const text = ref.inputId === row.id ? ownerText
          : prior && prior.position < row.position && origin && !origin.receipt && !origin.systemEvent
            && target.context?.replaces?.some(entry => entry.inputId === ref.inputId) ? extractPlainText(prior.content) : '';
        if (!Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end)
          || ref.start < 0 || ref.start >= ref.end || ref.end > text.length) {
          throw new Error('Agent Bot input scope is no longer available.');
        }
        return text.slice(ref.start, ref.end);
      });
      const mixed = (binding?.targets?.length ?? 0) > 1;
      const resolvedText = resolveAgentBotTargetText(target, ownerText, mixed);
      const inputAttachmentIds = attachmentIds?.filter(id => id.startsWith('input:'));
      const resolvedAttachments = selectAgentBotAttachmentsFromSources({
        currentContent: row.content,
        currentInputId: row.id,
        historicalByMessageId,
      }, inputAttachmentIds !== undefined ? { ...target, attachmentIds: inputAttachmentIds } : target, binding);
      return [{ id: row.id, text: resolvedText ?? '', ownerText, constraints, target,
        ...(resolvedText === undefined && { missingInstruction: true as const }),
        pinned: body.activityRootId === rootId, mixed, primaryRootId: binding.rootId, state: row.state,
        startupContinuationId: target.startupContinuationId, quotedClientId: readQuote ? body.replyQuote?.clientId : undefined,
        files: resolvedAttachments.files,
        ...(resolvedAttachments.missingIds.length > 0 && { missingAttachmentIds: resolvedAttachments.missingIds }) }];
    });
  };
  const goals: Awaited<ReturnType<typeof project>> = [];
  let after = 0;
  for (;;) {
    const rows = await page(after);
    owner.assertCurrent();
    goals.push(...await project(rows));
    if (rows.length < 128) return goals;
    after = rows.at(-1)!.position;
  }
}

export async function readAgentBotBackground(owner: Ledger, input: {
  sessionId: string;
  botId: string;
  inputId?: string;
  clearedAt: number | null;
  target?: AgentBotInputTarget;
  quote?: AgentBotBackground['quote'];
  sourceSnapshots?: ReadonlyMap<string, Omit<AgentBotBackgroundSource, 'rootId' | 'sessionId'>>;
}): Promise<AgentBotBackground | undefined> {
  const { sessionId, target, quote } = input;
  const selected = (target?.receiptTargetInputId ? target.context?.turns ?? [] : []).map(turn => ({ ...turn }));
  if (target?.receiptTargetInputId) {
    for (const inputId of new Set([target.rootInputId, target.receiptTargetInputId])) {
      if (inputId && !selected.some(turn => turn.rootId === target.rootId && turn.inputId === inputId)) {
        selected.push({ rootId: target.rootId, inputId });
      }
    }
    const [answer] = await owner.db.select({ id: messages.clientId }).from(messages)
      .where(and(visibleMessageFilter(sessionId, input.clearedAt), eq(messages.role, 'assistant'), duplexSurface,
        sql`json_extract(${duplexMetaJson}, '$.buddyParallel.rootId') = ${target.rootId}
          and json_extract(${duplexMetaJson}, '$.turnCompleted') = 1
          and coalesce(json_extract(${duplexMetaJson}, '$.botPrivateReply'), 0) = 0
          and coalesce(json_extract(${duplexMetaJson}, '$.buddyParallel.messageKind'), 'delivery') = 'delivery'
          and exists (select 1 from json_each(json_extract(${duplexMetaJson}, '$.buddyParallel.inputIds'))
            where value = ${target.receiptTargetInputId})`))
      .orderBy(desc(sql`${messages}.rowid`)).limit(1);
    owner.assertCurrent();
    const current = selected.find(turn => turn.rootId === target.rootId && turn.inputId === target.receiptTargetInputId);
    if (answer?.id && current) current.answerId = answer.id;
  }
  const requestedActivities = target?.context?.activities ?? [];
  const selectedMessages = [...new Set(target?.context?.messages)].filter(id => id !== quote?.id);
  const replaces = target?.context?.replaces ?? [];
  const constraints = target?.context?.constraints ?? [];
  const userQuotes = target?.context?.userQuotes ?? [];
  if (!target?.new && !selected.length && !selectedMessages.length && !requestedActivities.length && !quote
    && !replaces.length && !constraints.length && !userQuotes.length) return;
  const ids = [...new Set([
    ...selectedMessages, ...replaces.map(ref => ref.inputId), ...constraints.map(ref => ref.inputId),
    ...userQuotes.map(ref => ref.inputId),
    ...selected.flatMap(turn => turn.answerId ? [turn.inputId, turn.answerId] : [turn.inputId]),
  ])];
  const rows = new Map<string, { role: string; content: string; meta: unknown; position: number; createdAt: number; replyTo: string | null }>();
  for (let i = 0; i < ids.length; i += 400) {
    const batch = await owner.db.select({ id: mainChatId, role: messages.role, content: messages.content,
      meta: messages.agentMeta, createdAt: messages.createdAt, position: sql<number>`${messages}.rowid`,
      replyTo: sql<string | null>`json_extract(${duplexMetaJson}, '$.replyToClientId')` })
      .from(messages).where(and(visibleMessageFilter(sessionId, input.clearedAt), mainChatMessage,
        inArray(mainChatId, ids.slice(i, i + 400))));
    owner.assertCurrent();
    for (const row of batch) {
      if (!row.id || (row.role === 'user' && readParallelBuddyMeta(row.meta)?.surface !== 'agent-duplex'
        && isSyntheticTriggerContent(row.content))) continue;
      rows.set(row.id, row);
    }
  }
  const originals: NonNullable<AgentBotBackground['originals']>[number][] = [];
  if (userQuotes.length) {
    if (!input.inputId || !target || target.intent || target.receiptTargetInputId) throw new InvalidUserQuote();
    const [current] = await owner.db.select({ position: sql<number>`${messages}.rowid`, meta: messages.agentMeta })
      .from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .where(and(visibleMessageFilter(sessionId, input.clearedAt), mainChatMessage, duplexSurface,
        eq(messages.clientId, input.inputId), eq(messages.role, 'user'), eq(sessions.source, 'bot'),
        eq(sessions.status, 'active'), isNull(sessions.hiddenAt), isNull(sessions.remoteHostId), isNull(sessions.agentDeviceId),
        sql`${sessions.clearedAt} is ${input.clearedAt}`, eq(botSessionLinks.botId, input.botId),
        eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt),
        eq(botProfiles.canonicalSessionId, sessionId), eq(botProfiles.status, 'active'))).limit(1);
    owner.assertCurrent();
    const binding = parallelBuddyTarget(readParallelBuddyMeta(current?.meta), target.rootId);
    if (!current || !binding || binding.intent || JSON.stringify(binding.context?.userQuotes) !== JSON.stringify(userQuotes)) {
      throw new InvalidUserQuote();
    }
    const sources: AgentBotRoutingMessage[] = [];
    const seen = new Set<string>();
    const raw = userQuotes.flatMap<unknown>(ref => {
      const source = rows.get(ref.inputId);
      if (!source || source.role !== 'user' || source.position >= current.position) throw new InvalidUserQuote();
      const text = extractPlainText(source.content);
      const info = userSource(ref.inputId, source.content, readParallelBuddyMeta(source.meta));
      if (!seen.has(ref.inputId)) {
        sources.push({ id: ref.inputId, role: 'user', rootIds: [], position: source.position, text, ...info });
        seen.add(ref.inputId);
      }
      const slice = text.slice(ref.start, ref.end);
      originals.push({ ...ref, sessionId, text: slice });
      if (!ref.activityId) return [{ id: ref.inputId, kind: ref.kind, text: slice }];
      const part = info.parts?.find(item => item.activityId === ref.activityId);
      return part?.part === slice ? [{ id: ref.inputId, kind: ref.kind, activityId: ref.activityId }] : [];
    });
    if (JSON.stringify(bindUserQuotes(raw, sources, input.inputId)) !== JSON.stringify(userQuotes)) throw new InvalidUserQuote();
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
    return [{ rootId: ref.rootId, inputId: ref.inputId, ownerText: sourceTarget.instruction?.trim() || sourceTarget.part?.trim()
        || ((readParallelBuddyMeta(source.meta)?.targets?.length ?? 0) > 1 && !sourceTarget.sharedRequest ? '' : extractPlainText(source.content)), createdAt: source.createdAt,
      attachments: selectAgentBotAttachments(source.content, agentBotMaterialScope(readParallelBuddyMeta(source.meta)!, sourceTarget).attachmentIds, 'input').map(({ id, name, url }) => ({ id, name, url })),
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
  if (target) requestedActivitySet.add(target.rootId);
  const readSlice = ({ inputId, start, end }: AgentBotTextRef) => {
    const row = rows.get(inputId);
    const meta = readParallelBuddyMeta(row?.meta);
    if (!row || row.role !== 'user' || !meta || meta.receipt || meta.systemEvent
      || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end) return [];
    const text = extractPlainText(row.content);
    if (end > text.length) return [];
    return [{ inputId, text: text.slice(start, end), createdAt: row.createdAt }];
  };
  const corrections = replaces.flatMap(readSlice);
  const conditions = constraints.flatMap(readSlice);
  if (conditions.length !== constraints.length) {
    throw new Error('Agent Bot assignment conditions are no longer available.');
  }
  return { sessionId, goal: target?.new?.goal, quote, turns, ...(corrections.length && { corrections }),
    ...(originals.length && { originals }),
    ...(conditions.length && { constraints: conditions }),
    messages: selectedMessages.flatMap<NonNullable<AgentBotBackground['messages']>[number]>(id => {
      const row = rows.get(id);
      if (!row || (row.role !== 'user' && row.role !== 'assistant')) return [];
      const meta = readParallelBuddyMeta(row.meta);
      if (!target?.receiptTargetInputId) {
        if (row.role !== 'assistant') return [];
        if (meta) {
          const parsedMeta = typeof row.meta === 'string'
            ? (() => { try { return JSON.parse(row.meta) as { botPrivateReply?: unknown }; } catch { return undefined; } })()
            : (row.meta as { botPrivateReply?: unknown } | null);
          const isPrivate = Boolean(parsedMeta?.botPrivateReply);
          const coversGoal = Boolean(target && (meta.rootId === target.rootId
            || meta.coveredGoals?.some(covered => covered.rootId === target.rootId)));
          const allowedTarget = target?.new
            ? meta.rootId !== target.rootId && validRequested.includes(meta.rootId)
            : coversGoal;
          const directAllowed = Boolean(target?.directSession && (
            'projectPath' in target.directSession || !target.new
          ));
          if (!directAllowed || isPrivate || meta.receipt || meta.surface !== 'agent-duplex'
            || !allowedTarget
            || meta.targets && meta.targets.some(entry => entry.rootId !== target?.rootId)) return [];
          return [{ id, role: row.role, text: extractPlainText(row.content), createdAt: row.createdAt, rootId: meta.rootId }];
        }
        if (!isMainChatAnswer(id, row.replyTo)) return [];
      }
      if (row.role === 'user' && meta?.targets?.length) {
        const explicit = target?.context?.messageScopes?.find(scope => scope.id === id);
        const matched = meta.targets.filter(entry => explicit ? explicit.activityIds.includes(entry.rootId)
          : meta.targets!.length === 1 || requestedActivitySet.has(entry.rootId));
        if (explicit && matched.length !== explicit.activityIds.length) throw new Error('A selected main chat assignment changed.');
        return matched.map(entry => ({
          id, role: 'user' as const, createdAt: row.createdAt,
          text: entry.instruction?.trim() || entry.part?.trim()
            || (meta.targets!.length > 1 && !entry.sharedRequest ? '' : extractPlainText(row.content)),
          rootId: entry.rootId,
          attachments: selectAgentBotAttachments(row.content, agentBotMaterialScope(meta, entry).attachmentIds, 'input')
            .map(({ id, name, url }) => ({ id, name, url })),
        }));
      }
      const text = assignmentEvidence(extractPlainText(row.content), target?.assignment);
      if (!text && target?.assignment) return [];
      return [{ id, role: row.role, createdAt: row.createdAt, text, rootId: meta?.rootId,
        attachments: readAgentBotInputBody(row.content).duplexAttachments?.map(({ id, name, url }) => ({ id, name, url })) }];
    }),
    sources: rootIds.map(rootId => ({
      rootId,
      sessionId: lanes.get(rootId),
      ...input.sourceSnapshots?.get(rootId),
    })) };
}
