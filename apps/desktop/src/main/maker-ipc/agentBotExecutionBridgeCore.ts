import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { botDelegations, messages, sessions } from '../localDb/schema.js';
import { readAgentBotArchiveTime, readAgentBotLifecycle } from './agentBotActivityInbox.js';
import { readExecutionDecision, type ExecutionEvent } from './agentBotDirect.js';
import { agentBotPublicationId, duplexMetaJson, readAgentBotActivityRoot, readAgentBotGoalVersion } from './agentBotLedger.js';
import { extractPlainText } from './agentHandoff.js';
import { readExecutionOutput, readExecutionChatLink, updateBuddyActivityObjective } from './buddyActivity.js';
import { interruptGoalFollowUp, pauseGoalFollowUp, recordExecutionFollowUp } from './agentBotGoalFollowUpCore.js';
import { exchange, visibleExecutionInput as visible, executionDigest, executionRequirements, type Exchange } from './agentBotExecutionFactsCore.js';

type Owner = { db: DbClient['drizzle']; client: DbClient; assertCurrent(): void; notify(botId: string): void };
type Address = { parent: string; rootId: string; anchor: string };
type Ports = Owner & {
  available(sessionId: string): boolean;
  review(address: Address, event: ExecutionEvent): Promise<string>;
  publish(address: Address, publicationId: string, text: string, current: () => Promise<boolean>): Promise<void>;
};

const ready = sql`(json_extract(${exchange}, '$.botId') is not null and (json_extract(${exchange}, '$.inputSeen') is null or
  (json_extract(${exchange}, '$.terminal') is not null and json_extract(${exchange}, '$.resultSeen') is null)))`;

function attachments(content: string) {
  if (!content.startsWith('{')) return [];
  try {
    const body = JSON.parse(content);
    return ['files', 'images'].flatMap(kind => Array.isArray(body[kind])
      ? body[kind].slice(0, 32).map((file: unknown, index: number) => ({
        id: `${kind}:${index}`,
        name: file && typeof file === 'object' && 'name' in file && typeof file.name === 'string'
          ? file.name.split(/[\\/]/).at(-1)!.slice(0, 255) : kind,
      })) : []).slice(0, 32);
  } catch {
    return [];
  }
}

function excerpt(text: string, limit: number) {
  return text.length <= limit ? text : `${text.slice(0, limit / 2)}\n…\n${text.slice(-limit / 2)}`;
}

async function currentAddress(ports: Ports, sessionId: string) {
  ports.assertCurrent();
  if (!ports.available(sessionId)) return;
  const link = await readExecutionChatLink(ports.db, sessionId);
  if (!link || !ports.available(link.parent)) return;
  const root = await readAgentBotActivityRoot(ports.db, link.parent, link.rootId);
  if (!root || readAgentBotArchiveTime(root.agentMeta, link.rootId) !== null
    || readAgentBotLifecycle(root.agentMeta, link.rootId)?.phase === 'archiving') return;
  const version = await readAgentBotGoalVersion(ports, link.parent, link.rootId);
  if (!version?.id || version.intent || version.manualClosedAt != null || !ports.available(sessionId)
    || !ports.available(link.parent)) return;
  return { ...link, anchor: version.id };
}

export async function pauseExecutionGoal(ports: Pick<Ports, 'db' | 'client' | 'assertCurrent' | 'notify'>, sessionId: string) {
  const link = await readExecutionChatLink(ports.db, sessionId);
  if (!link) return;
  const latest = await readAgentBotGoalVersion(ports, link.parent, link.rootId);
  if (latest?.id && !latest.intent && await pauseGoalFollowUp(ports, { ...link, anchor: latest.id })) ports.notify(link.botId);
}

async function eventFor(owner: Owner, row: { sessionId: string; clientId: string; content: string }, state: Exchange, result: boolean) {
  const terminal = result ? state.terminal : undefined;
  const answer = terminal?.outcome === 'completed'
    ? await readExecutionOutput(owner.db, row.sessionId, terminal.activeInputId, terminal.outputId)
    : undefined;
  owner.assertCurrent();
  const event = {
    source: terminal ? 'execution_result' : 'execution_user_input', sessionId: row.sessionId, inputId: row.clientId,
    text: excerpt(extractPlainText(row.content), 24000), attachments: attachments(row.content),
    ...(state.mixed && { mixed: true as const }),
    ...(terminal && { outcome: terminal.outcome, answer: answer && excerpt(answer.text, 24000), outputId: answer?.id }),
    ...(result && { assessment: state.resultReview?.assessment ?? state.inputReview?.assessment }),
  } satisfies ExecutionEvent;
  return { event, digest: answer ? executionDigest(answer.text) : undefined };
}

export async function recentExecutionChats(owner: Owner & Partial<Pick<Ports, 'available'>>, parent: string,
  tasks: readonly { sessionId: string; activityId: string }[]) {
  const recent = new Map<string, ExecutionEvent>();
  if (!tasks.length) return recent;
  const roots = new Map(tasks.map(task => [task.sessionId, task.activityId]));
  const rows = await owner.db.select({ sessionId: messages.sessionId, clientId: messages.clientId, content: messages.content, exchange,
    position: sql<number>`max(${messages}.rowid)` })
    .from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(visible, inArray(messages.sessionId, [...roots.keys()]), sql`json_extract(${exchange}, '$.parent') = ${parent}`))
    .groupBy(messages.sessionId);
  owner.assertCurrent();
  for (const row of rows) {
    const state: Exchange = JSON.parse(row.exchange);
    if (owner.available?.(parent) === false || owner.available?.(row.sessionId) === false
      || recent.has(row.sessionId) || roots.get(row.sessionId) !== state.rootId
      || state.inputDigest && state.inputDigest !== executionDigest(row.content)) continue;
    const link = await readExecutionChatLink(owner.db, row.sessionId);
    if (!link || link.parent !== parent || link.rootId !== state.rootId || state.botId && state.botId !== link.botId
      || state.delegationId && state.delegationId !== link.delegationId || state.revision !== undefined && state.revision !== link.revision
      || (await readAgentBotGoalVersion(owner, parent, state.rootId))?.id !== state.anchor) continue;
    const { event, digest } = await eventFor(owner, row, state, true);
    if (state.resultReview && (state.resultReview.outputDigest !== digest || state.resultReview.outputId !== event.outputId)) continue;
    const expected = state.resultReview?.requestDigest ?? state.inputReview?.requestDigest;
    if (expected) {
      const requests = await executionRequirements(owner, { ...link, anchor: state.anchor }, { ...link, ...row }).catch(() => undefined);
      owner.assertCurrent();
      if (!requests || executionDigest(JSON.stringify(requests)) !== expected) continue;
    }
    if (owner.available?.(parent) === false || owner.available?.(row.sessionId) === false) continue;
    recent.set(row.sessionId, { ...event, text: excerpt(event.text, 800), answer: event.answer && excerpt(event.answer, 1200) });
  }
  return recent;
}

export function createExecutionBridge(onError: () => void) {
  const jobs = new Map<string, { dirty: boolean; done: Promise<void> }>();
  const admissions = new Map<string, Promise<void>>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  const owners = new WeakMap<DbClient, number>();
  let sequence = 0;
  const keyFor = (ports: Ports, sessionId: string) => {
    if (!owners.has(ports.client)) owners.set(ports.client, ++sequence);
    return JSON.stringify([owners.get(ports.client), sessionId]);
  };

  async function reviewNext(ports: Ports, sessionId: string) {
    ports.assertCurrent();
    const [row] = await ports.db.select({ id: messages.id, sessionId: messages.sessionId, clientId: messages.clientId,
      content: messages.content, exchange }).from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .where(and(visible, eq(messages.sessionId, sessionId), ready))
      .orderBy(sql`${messages}.rowid`).limit(1);
    ports.assertCurrent();
    if (!row) return false;
    const state: Exchange = JSON.parse(row.exchange);
    const result = !!state.inputSeen;
    const address = { parent: state.parent, rootId: state.rootId, anchor: state.anchor };
    const seen = result ? '$.agentBotExchange.resultSeen' : '$.agentBotExchange.inputSeen';
    const reviewPath = result ? '$.agentBotExchange.resultReview' : '$.agentBotExchange.inputReview';
    const attemptPath = result ? '$.agentBotExchange.resultAttempts' : '$.agentBotExchange.inputAttempts';
    const filter = and(eq(messages.id, row.id), eq(messages.sessionId, sessionId), eq(messages.clientId, row.clientId),
      eq(messages.content, row.content), isNull(messages.rewindAt), sql`json_extract(${duplexMetaJson}, ${seen}) is null`, ready);
    const current = async () => {
      const link = await currentAddress(ports, sessionId);
      if (!link || link.parent !== state.parent || link.rootId !== state.rootId || link.anchor !== state.anchor
        || state.botId && state.botId !== link.botId || state.delegationId && state.delegationId !== link.delegationId
        || state.revision !== undefined && state.revision !== link.revision
        || state.inputDigest && state.inputDigest !== executionDigest(row.content)) return;
      const [latest] = await ports.db.select({ id: messages.id, content: messages.content, exchange }).from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
        .where(and(visible, eq(messages.sessionId, sessionId), sql`${exchange} is not null`))
        .orderBy(desc(sql`${messages}.rowid`)).limit(1);
      ports.assertCurrent();
      if (latest?.id !== row.id || latest.content !== row.content || !ports.available(sessionId) || !ports.available(state.parent)) return;
      const present: Exchange = JSON.parse(latest.exchange);
      if ((result ? present.resultSeen : present.inputSeen) || present.anchor !== state.anchor
        || result && JSON.stringify(present.terminal) !== JSON.stringify(state.terminal)) return;
      return link;
    };
    const update = async (patch: ReturnType<typeof sql>) => {
      const [changed] = await drizzleForWrite(ports.client, ports.assertCurrent).update(messages)
        .set({ agentMeta: patch }).where(filter).returning({ id: messages.id });
      ports.assertCurrent();
      return Boolean(changed);
    };
    try {
      const link = await current();
      if (link) {
        const { event, digest } = await eventFor(ports, row, state, result);
        const previous = result ? state.resultReview : state.inputReview;
        const turn = { sessionId, clientId: row.clientId, revision: link.revision, delegationId: link.delegationId };
        const requests = await executionRequirements(ports, link, turn);
        const requestDigest = executionDigest(JSON.stringify(requests));
        if (!await current()) return true;
        const decision = previous ?? readExecutionDecision(await ports.review(address, { ...event, requirements: requests }), event);
        const valid = async () => {
          if (previous && (previous.outputDigest !== digest || previous.outputId !== event.outputId
            || previous.requestDigest !== requestDigest)) return false;
          if (!await current() || executionDigest(JSON.stringify(await executionRequirements(ports, link, turn))) !== requestDigest) return false;
          const latest = await eventFor(ports, row, state, result);
          return latest.event.outputId === event.outputId && latest.digest === digest && Boolean(await current());
        };
        if (await valid()) {
          const id = agentBotPublicationId(link.rootId, row.id, event.source);
          if (!previous) {
            const review = { ...decision, at: Date.now(), outputId: event.outputId, outputDigest: digest, requestDigest,
              ...(decision.reply && { publicationId: id }) };
            if (!await update(sql`json_set(${duplexMetaJson}, ${reviewPath}, json(${JSON.stringify(review)}))`)) return true;
            if (decision.goalUpdate) {
              ports.assertCurrent();
              await updateBuddyActivityObjective(ports.db, { parentSessionId: link.parent, rootId: link.rootId, title: decision.goalUpdate.title });
            }
            ports.notify(link.botId);
          }
          if (decision.assessment?.relation === 'same' && (!state.mixed || decision.control === 'pause') && state.at) {
            const fulfillment = decision.assessment.fulfillment;
            const status = decision.control === 'pause' || fulfillment === 'needs_user' ? 'paused'
              : fulfillment === 'met' ? 'met' : fulfillment === 'partial' ? 'waiting' : 'active';
            if (await recordExecutionFollowUp(ports, address, { sessionId, inputId: row.clientId, at: state.at },
              status, decision.assessment.summary ?? decision.progress, decision.control === 'resume')) ports.notify(link.botId);
          }
          if (decision.reply && !state.mixed) {
            const [existing] = await ports.db.select({ id: messages.id }).from(messages)
              .where(and(eq(messages.sessionId, link.parent), eq(messages.clientId, id))).limit(1);
            if (!existing && await valid()) await ports.publish(address, id, decision.reply.trim(), valid);
          }
        }
      }
      await update(sql`json_set(${duplexMetaJson}, ${seen}, json('true'))`);
    } catch {
      ports.assertCurrent();
      onError();
      const count = (result ? state.resultAttempts : state.inputAttempts) ?? 0;
      if (count >= 2) {
        await update(sql`json_set(${duplexMetaJson}, ${attemptPath}, 3, ${seen}, json('true'))`);
        if (state.botId) ports.notify(state.botId);
        return true;
      }
      if (await update(sql`json_set(${duplexMetaJson}, ${attemptPath}, ${count + 1})`)) {
        const key = keyFor(ports, sessionId);
        const timer = setTimeout(() => {
          retries.delete(key);
          void schedule(ports, sessionId);
        }, count ? 5000 : 1000);
        timer.unref?.();
        retries.set(key, timer);
      }
      return false;
    }
    return true;
  }

  function schedule(ports: Ports, sessionId: string) {
    const key = keyFor(ports, sessionId);
    clearTimeout(retries.get(key));
    retries.delete(key);
    const job = jobs.get(key);
    if (job) { job.dirty = true; return job.done; }
    const next = { dirty: false, done: Promise.resolve() };
    jobs.set(key, next);
    next.done = (async () => {
      do {
        next.dirty = false;
        while (await reviewNext(ports, sessionId)) ports.assertCurrent();
      } while (next.dirty && !retries.has(key));
    })().catch(onError).finally(() => jobs.delete(key));
    return next.done;
  }

  async function record(ports: Ports, sessionId: string, inputId: string, turnInputIds: readonly string[]) {
    const link = await currentAddress(ports, sessionId);
    if (!link || link.assignments.includes(inputId)) return;
    const [input] = await ports.db.select({ content: messages.content }).from(messages)
      .innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .where(and(visible, eq(messages.sessionId, sessionId), eq(messages.clientId, inputId))).limit(1);
    if (!input) return;
    const state: Exchange = { parent: link.parent, rootId: link.rootId, anchor: link.anchor,
      botId: link.botId, delegationId: link.delegationId, revision: link.revision,
      inputDigest: executionDigest(input.content), at: Date.now(), turnInputIds: [...new Set([...turnInputIds, inputId])],
      ...(turnInputIds.some(id => link.assignments.includes(id)) && { mixed: true }) };
    const [changed] = await drizzleForWrite(ports.client, ports.assertCurrent).update(messages)
      .set({ agentMeta: sql`json_set(coalesce(${duplexMetaJson}, '{}'), '$.agentBotExchange', json(${JSON.stringify(state)}))` })
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, inputId), eq(messages.role, 'user'),
        eq(messages.content, input.content), isNull(messages.rewindAt), isNull(exchange))).returning({ id: messages.id });
    if (changed) {
      interruptGoalFollowUp(ports, link);
      ports.notify(link.botId);
      void schedule(ports, sessionId);
    }
  }

  function accept(ports: Ports, sessionId: string, inputId: string, turnInputIds: readonly string[]) {
    const key = JSON.stringify([keyFor(ports, sessionId), inputId]);
    const pending = admissions.get(key);
    if (pending) return pending;
    const work = record(ports, sessionId, inputId, turnInputIds).finally(() => admissions.delete(key));
    admissions.set(key, work);
    return work;
  }

  async function finish(ports: Ports, sessionId: string, inputId: string, terminal: NonNullable<Exchange['terminal']>) {
    await admissions.get(JSON.stringify([keyFor(ports, sessionId), inputId]));
    const filter = and(eq(messages.sessionId, sessionId), eq(messages.clientId, inputId),
      eq(messages.role, 'user'), isNull(messages.rewindAt), sql`${exchange} is not null`);
    const [row] = await ports.db.select({ exchange }).from(messages).where(filter).limit(1);
    ports.assertCurrent();
    if (!row) return false;
    const state: Exchange = JSON.parse(row.exchange);
    if (terminal.activeInputId !== inputId && !state.turnInputIds?.includes(terminal.activeInputId)) return !state.mixed;
    if (!state.terminal) {
      const [changed] = await drizzleForWrite(ports.client, ports.assertCurrent).update(messages)
        .set({ agentMeta: sql`json_set(${duplexMetaJson}, '$.agentBotExchange.terminal', json(${JSON.stringify({ ...terminal, at: Date.now() })}),
          '$.agentBotExchange.resultSeen', json(${state.mixed ? 'true' : 'null'}))` })
        .where(and(filter, sql`json_extract(${exchange}, '$.terminal') is null`)).returning({ id: messages.id });
      if (changed) {
        if (state.botId && ports.available(sessionId)) ports.notify(state.botId);
        void schedule(ports, sessionId);
      }
    }
    return !state.mixed;
  }

  async function recover(ports: Ports) {
    const rows = await ports.db.selectDistinct({ sessionId: messages.sessionId, inputId: messages.clientId, exchange }).from(botDelegations)
      .innerJoin(messages, eq(messages.sessionId, botDelegations.childSessionId))
      .innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .where(and(visible, or(ready, sql`json_extract(${exchange}, '$.botId') is not null and json_extract(${exchange}, '$.mixed') is null
        and json_extract(${exchange}, '$.terminal') is null`)));
    ports.assertCurrent();
    for (const { sessionId, inputId, exchange: raw } of rows) {
      const state: Exchange = JSON.parse(raw);
      const link = await currentAddress(ports, sessionId);
      if (!link || link.parent !== state.parent || link.rootId !== state.rootId || link.anchor !== state.anchor
        || state.revision !== undefined && state.revision !== link.revision) continue;
      const output = !state.terminal && !state.mixed && await readExecutionOutput(ports.db, sessionId, inputId);
      if (output) {
        ports.assertCurrent();
        await finish(ports, sessionId, inputId, { activeInputId: inputId, outcome: 'completed', outputId: output.id });
      } else {
        ports.notify(link.botId);
        if (!state.inputSeen || state.terminal) void schedule(ports, sessionId);
      }
    }
  }

  async function notifyQueue(ports: Ports, sessionId: string) {
    const link = await currentAddress(ports, sessionId);
    if (link) ports.notify(link.botId);
  }

  return { accept, finish, recover, notifyQueue, idle: (sessionId: string) => Promise.all([...jobs]
    .filter(([key]) => JSON.parse(key)[1] === sessionId).map(([, job]) => job.done)) };
}
