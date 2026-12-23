import { createHash } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { AgentBotActivityItem } from '../../shared/agentBotActivities.js';
import type { BuddyActivityPhase, BuddyActivityView } from '../../shared/buddyActivity.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { botDelegations, botProfiles, botSessionLinks, messages, sessions } from '../localDb/schema.js';
import type { ExecutionDecision, ExecutionEvent } from './agentBotDirect.js';
import { agentBotPublicationId, duplexMetaJson, duplexRoot, duplexSurface, duplexTargets, readAgentBotBackground,
  visibleDuplexGoals } from './agentBotLedger.js';
import { extractPlainText } from './agentHandoff.js';
import { readExecutionOutput } from './buddyActivity.js';

type Review = ExecutionDecision & { at: number; outputId?: string; outputDigest?: string; requestDigest: string; publicationId?: string };
export type Exchange = {
  parent: string;
  rootId: string;
  anchor: string;
  botId?: string;
  revision?: number;
  delegationId?: string;
  turnInputIds?: string[];
  inputDigest?: string;
  at?: number;
  mixed?: true;
  inputSeen?: true;
  inputReview?: Review;
  inputAttempts?: number;
  terminal?: { outcome: NonNullable<ExecutionEvent['outcome']>; outputId?: string; activeInputId: string; at?: number };
  resultSeen?: true;
  resultReview?: Review;
  resultAttempts?: number;
};

export type ExecutionRuntime = {
  available(sessionId: string): boolean;
  active(sessionId: string, inputId: string): boolean;
  queued(sessionId: string): boolean;
};

export const exchange = sql<string>`case when json_type(${duplexMetaJson}, '$.agentBotExchange') = 'object'
  then json_extract(${duplexMetaJson}, '$.agentBotExchange') end`;
export const visibleExecutionInput = and(eq(messages.role, 'user'), isNull(messages.rewindAt),
  eq(sessions.status, 'active'), ne(sessions.source, 'shared'), isNull(sessions.remoteHostId),
  isNull(sessions.agentDeviceId), isNull(sessions.hiddenAt), or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)));

export function executionDigest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export async function executionRequirements(owner: { db: DbClient['drizzle']; assertCurrent(): void },
  link: { parent: string; rootId: string; anchor: string; botId: string },
  turn: { sessionId: string; clientId: string; revision: number; delegationId: string }) {
  const { parent, rootId, botId } = link;
  const goals = await visibleDuplexGoals(owner, parent, rootId);
  const [session] = await owner.db.select({ clearedAt: sessions.clearedAt }).from(sessions)
    .where(and(eq(sessions.id, parent), eq(sessions.status, 'active'), eq(sessions.source, 'bot'),
      isNull(sessions.hiddenAt), isNull(sessions.remoteHostId), isNull(sessions.agentDeviceId))).limit(1);
  owner.assertCurrent();
  if (!session || goals.at(-1)?.id !== link.anchor) throw new Error('Execution scope changed.');
  const main = await Promise.all(goals.filter(goal => !goal.target.intent).map(async goal => {
    const background = goal.target.context?.userQuotes?.length ? await readAgentBotBackground(owner, {
      inputId: goal.id, target: goal.target, sessionId: parent, botId, clearedAt: session.clearedAt,
    }) : undefined;
    return { inputId: goal.id, text: goal.text, constraints: goal.constraints,
      originals: background?.originals?.map(({ inputId, text }) => ({ inputId, text })) };
  }));
  const position = sql<number>`${messages}.rowid`;
  const current = owner.db.select({ position }).from(messages)
    .where(and(eq(messages.sessionId, turn.sessionId), eq(messages.clientId, turn.clientId))).limit(1);
  const earlier = await owner.db.select({ inputId: messages.clientId, content: messages.content,
    digest: sql<string>`json_extract(${exchange}, '$.inputDigest')` })
    .from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(visibleExecutionInput, eq(messages.sessionId, turn.sessionId), sql`${position} < (${current})
      and json_extract(${exchange}, '$.parent') = ${parent} and json_extract(${exchange}, '$.botId') = ${botId}
      and json_extract(${exchange}, '$.rootId') = ${rootId} and json_extract(${exchange}, '$.anchor') = ${link.anchor}
      and json_extract(${exchange}, '$.revision') = ${turn.revision} and json_extract(${exchange}, '$.delegationId') = ${turn.delegationId}
      and coalesce(json_extract(${exchange}, '$.resultReview.assessment.relation'),
        json_extract(${exchange}, '$.inputReview.assessment.relation')) = 'same'`))
    .orderBy(position);
  owner.assertCurrent();
  return [...main, ...earlier.flatMap(({ inputId, content, digest }) => inputId && executionDigest(content) === digest
    ? [{ sessionId: turn.sessionId, inputId, text: extractPlainText(content), constraints: [] }] : [])];
}

type Fact = {
  position: number;
  rootId: string;
  sessionId: string;
  phase: BuddyActivityPhase;
  at: number;
  progress?: string;
  stopped?: boolean;
  goal?: ExecutionDecision['goalUpdate'];
  state?: AgentBotActivityItem['state'];
  result?: AgentBotActivityItem['executionResult'];
};

type ExecutionFacts = Map<string, { task: Fact; goal?: Fact; verify?: () => Promise<void> }>;

export async function readExecutionFacts(db: DbClient['drizzle'], parent: string,
  bot: { botId: string; clearedAt: number | null; execution?: ExecutionRuntime },
  pending: (sessionId: string) => boolean, roots?: readonly string[]) {
  const facts: ExecutionFacts = new Map();
  const runtime = bot.execution;
  if (!runtime?.available(parent)) return facts;
  const main = alias(sessions, 'execution_parent');
  const context = sql`case when json_valid(${botDelegations.contextRefsJson}) then ${botDelegations.contextRefsJson} end`;
  const root = sql<string>`json_extract(${context}, '$.duplex.rootId')`;
  const local = and(eq(sessions.status, 'active'), ne(sessions.source, 'shared'), isNull(sessions.hiddenAt),
    isNull(sessions.remoteHostId), isNull(sessions.agentDeviceId));
  const background = sql`coalesce(json_extract(${exchange}, '$.resultReview.assessment.relation'),
    json_extract(${exchange}, '$.inputReview.assessment.relation'), '') = 'background'`;
  const rows = await db.select({ sessionId: sessions.id, root, revision: botDelegations.runSequence, delegationId: botDelegations.id,
    position: sql<number>`max(${messages}.rowid)`, id: messages.id, inputId: messages.clientId,
    content: messages.content, createdAt: messages.createdAt, exchange })
    .from(botDelegations).innerJoin(sessions, eq(sessions.id, botDelegations.childSessionId))
    .innerJoin(botProfiles, and(eq(botProfiles.id, botDelegations.requestingBotId),
      eq(botProfiles.status, 'active'), eq(botProfiles.canonicalSessionId, parent)))
    .innerJoin(botSessionLinks, and(eq(botSessionLinks.sessionId, parent), eq(botSessionLinks.botId, bot.botId),
      eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt)))
    .innerJoin(main, and(eq(main.id, parent), eq(main.status, 'active'), eq(main.source, 'bot'), isNull(main.hiddenAt),
      isNull(main.remoteHostId), isNull(main.agentDeviceId), sql`${main.clearedAt} is ${bot.clearedAt}`))
    .leftJoin(messages, and(eq(messages.sessionId, sessions.id), visibleExecutionInput,
      sql`json_extract(${exchange}, '$.parent') = ${parent} and json_extract(${exchange}, '$.rootId') = ${root}
        and json_extract(${exchange}, '$.mixed') is null`))
    .where(and(local, eq(botDelegations.requestingBotId, bot.botId), eq(botDelegations.parentSessionId, parent),
      roots && inArray(root, [...roots]), sql`${botDelegations.acceptedAt} is not null
        and json_extract(${context}, '$.duplex.direct') = 1 and json_extract(${context}, '$.cancellation') is null
        and json_extract(${context}, '$.manualClosedAt') is null
        and (json_extract(${context}, '$.closeoutContinuation') is null
          or not (json_extract(${context}, '$.phase') in ('working', 'verifying', 'retrying')
            or (json_extract(${context}, '$.phase') = 'reviewing'
              and coalesce(json_extract(${context}, '$.reportHash'), '') <> ''
              and coalesce(json_extract(${context}, '$.conclusion'), '') <> ''
              and json_type(${context}, '$.checkpoint') = 'object'
              and coalesce(json_extract(${context}, '$.checkpoint.settled'), 0) = 0
              and coalesce(json_extract(${context}, '$.checkpoint.nativeFailure'), 0) = 0)))`))
    .groupBy(botDelegations.id, background).orderBy(desc(sql`max(${messages}.rowid)`));
  if (!rows.length) return facts;
  const versions = await db.select({ root: duplexRoot, id: messages.clientId, position: sql<number>`max(${messages}.rowid)`,
    intent: sql`json_extract(duplex_target.value, '$.intent')`, closed: sql`json_extract(duplex_target.value, '$.manualClosedAt')` })
    .from(messages).innerJoin(duplexTargets, sql`true`)
    .where(and(duplexSurface, eq(messages.sessionId, parent), eq(messages.role, 'user'), isNull(messages.rewindAt),
      bot.clearedAt === null ? undefined : gt(messages.createdAt, bot.clearedAt),
      inArray(duplexRoot, [...new Set(rows.map(row => row.root))]),
      sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null
        and json_extract(${duplexMetaJson}, '$.buddyParallel.systemEvent') is null`)).groupBy(duplexRoot);
  const anchors = new Map(versions.map(version => [version.root, version]));
  for (const row of rows) {
    const { sessionId, root: rootId, inputId } = row;
    const version = anchors.get(rootId);
    if (!version?.id || version.intent || version.closed != null || !runtime.available(sessionId)) continue;
    const queued = runtime.queued(sessionId);
    const state: Exchange | undefined = row.exchange ? JSON.parse(row.exchange) : undefined;
    if (state && (!inputId || version.id !== state.anchor || state.botId && state.botId !== bot.botId
      || state.revision !== undefined && row.revision !== state.revision
      || state.delegationId && row.delegationId !== state.delegationId
      || state.inputDigest && state.inputDigest !== executionDigest(row.content ?? ''))) {
      if (queued && !facts.has(sessionId)) facts.set(sessionId, { task: { sessionId, rootId, phase: 'queued', at: 0, position: 0 } });
      continue;
    }
    if (!state && !queued) continue;
    const terminal = state?.terminal;
    const input = state?.inputReview;
    const review = state?.resultReview;
    const assessment = review?.assessment ?? input?.assessment;
    const running = !terminal && inputId && runtime.active(sessionId, inputId);
    const waiting = running && pending(sessionId);
    const phase = waiting ? 'waiting' : running ? 'working'
      : !terminal ? 'reviewing' : terminal.outcome === 'completed' ? 'completed' : 'failed';
    const at = review?.at ?? terminal?.at ?? input?.at ?? state?.at ?? row.createdAt ?? 0;
    const fact: Fact = { sessionId, rootId, phase, at, position: row.position ?? 0,
      stopped: terminal?.outcome === 'cancelled' || terminal?.outcome === 'interrupted' };
    const entry = facts.get(sessionId) ?? { task: queued && !running ? { ...fact, phase: 'queued', stopped: false } : fact };
    facts.set(sessionId, entry);
    if (!state || assessment?.relation === 'background' || entry.goal) continue;
    entry.goal = fact;
    const related = assessment?.relation === 'same';
    fact.state = waiting ? 'waiting' : !related ? 'reviewing' : running ? 'running'
      : !terminal ? 'reviewing' : terminal.outcome !== 'completed' ? 'failed'
      : review?.assessment?.fulfillment === 'needs_user' ? 'waiting' : 'reviewing';
    fact.goal = review?.goalUpdate ?? input?.goalUpdate;
    fact.progress = review?.assessment?.summary ?? review?.progress ?? input?.progress;
    const anchor = version.id;
    entry.verify = async () => {
      const expected = review?.requestDigest ?? input?.requestDigest;
      if (expected && inputId) {
        const assertCurrent = () => {
          if (!runtime.available(parent) || !runtime.available(sessionId)) throw new Error('Execution scope changed.');
        };
        const requests = await executionRequirements({ db, assertCurrent }, { parent, rootId, botId: bot.botId, anchor },
          { sessionId, clientId: inputId, revision: row.revision, delegationId: row.delegationId }).catch(() => undefined);
        if (!requests || expected !== executionDigest(JSON.stringify(requests))) {
          fact.state = 'reviewing';
          fact.progress = undefined;
          fact.goal = undefined;
          return;
        }
      }
      if (terminal?.outcome !== 'completed' || !row.id || !inputId || !review?.outputId && state.botId) return;
      const output = await readExecutionOutput(db, sessionId, terminal.activeInputId, terminal.outputId);
      if (!output || !runtime.available(sessionId) || !runtime.available(parent)
        || terminal.activeInputId !== inputId && !state.turnInputIds?.includes(terminal.activeInputId)
        || review && (review.outputId !== output.id || review.outputDigest !== executionDigest(output.text))) {
        fact.state = 'reviewing';
        fact.progress = undefined;
        fact.goal = input?.goalUpdate;
        return;
      }
      const publicationId = agentBotPublicationId(rootId, row.id, 'execution_result');
      if (!state.botId && state.resultSeen) {
        fact.result = { publicationId, anchor };
        return;
      }
      if (review?.assessment?.fulfillment !== 'met' || review.outputId !== output.id
        || !review.assessment.evidence.includes(inputId) || !review.assessment.evidence.includes(output.id)
        || !review.assessment.summary || !related) return;
      fact.state = 'completed';
      fact.result = { anchor, sessionId, clientId: output.id, summary: review.assessment.summary,
        ...(review.publicationId === publicationId && { publicationId }) };
    };
  }
  return facts;
}

export function projectExecution(view: BuddyActivityView, fact?: Fact): BuddyActivityView {
  if (!fact) return view;
  return { ...view, phase: fact.phase, progress: fact.progress ?? null, waitingForWorkers: undefined,
    cancellation: fact.stopped ? 'stopped' : undefined };
}
