import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { parallelBuddyTargets } from '../../shared/buddyParallelDm.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { botDelegations, messages, sessions } from '../localDb/schema.js';
import { readAgentBotArchiveTime, readAgentBotLifecycle } from './agentBotActivityInbox.js';
import { readExecutionDecision, type ExecutionEvent } from './agentBotDirect.js';
import { agentBotPublicationId, duplexMetaJson, readAgentBotActivityRoot, readAgentBotGoalVersion, updateAgentBotInput } from './agentBotLedger.js';
import { extractPlainText } from './agentHandoff.js';
import { readExecutionAnswer, readExecutionChatLink } from './buddyActivity.js';

type Owner = { db: DbClient['drizzle']; client: DbClient; assertCurrent(): void; notify(botId: string): void };
type Address = { parent: string; rootId: string; anchor: string };
type Exchange = Address & {
  mixed?: true;
  inputSeen?: true;
  terminal?: { outcome: NonNullable<ExecutionEvent['outcome']>; outputId?: string; activeInputId: string };
  resultSeen?: true;
};

type Ports = Owner & {
  available(sessionId: string): boolean;
  review(address: Address, event: ExecutionEvent): Promise<string>;
  publish(address: Address, publicationId: string, text: string, current: () => Promise<boolean>): Promise<void>;
};

const exchange = sql<string>`case when json_type(${duplexMetaJson}, '$.agentBotExchange') = 'object'
  then json_extract(${duplexMetaJson}, '$.agentBotExchange') end`;
const ready = sql`(${exchange} is not null and (json_extract(${exchange}, '$.inputSeen') is null or
  (json_extract(${exchange}, '$.terminal') is not null and json_extract(${exchange}, '$.resultSeen') is null)))`;
const visible = and(eq(messages.role, 'user'), isNull(messages.rewindAt), eq(sessions.status, 'active'), ne(sessions.source, 'shared'),
  isNull(sessions.remoteHostId), isNull(sessions.agentDeviceId), isNull(sessions.hiddenAt),
  or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)));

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

async function eventFor(owner: Owner, row: { sessionId: string; clientId: string; content: string }, state: Exchange, result: boolean) {
  const terminal = result ? state.terminal : undefined;
  const answer = terminal?.outcome === 'completed'
    ? await readExecutionAnswer(owner.db, row.sessionId, terminal.activeInputId, terminal.outputId, true)
    : undefined;
  owner.assertCurrent();
  return {
    source: terminal ? 'execution_result' : 'execution_user_input', sessionId: row.sessionId, inputId: row.clientId,
    text: excerpt(extractPlainText(row.content), 24000), attachments: attachments(row.content),
    ...(terminal && { outcome: terminal.outcome, answer: answer && excerpt(answer, 24000) }),
  } satisfies ExecutionEvent;
}

export async function recentExecutionChats(owner: Owner, parent: string, tasks: readonly { sessionId: string; activityId: string }[]) {
  const recent = new Map<string, ExecutionEvent>();
  if (!tasks.length) return recent;
  const roots = new Map(tasks.map(task => [task.sessionId, task.activityId]));
  const rows = await owner.db.select({ sessionId: messages.sessionId, clientId: messages.clientId, content: messages.content, exchange })
    .from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(visible, inArray(messages.sessionId, [...roots.keys()]), sql`json_extract(${exchange}, '$.parent') = ${parent}`))
    .orderBy(desc(messages.createdAt), desc(sql`${messages}.rowid`)).limit(12);
  owner.assertCurrent();
  for (const row of rows) {
    const state: Exchange = JSON.parse(row.exchange);
    if (recent.has(row.sessionId) || roots.get(row.sessionId) !== state.rootId) continue;
    const event = await eventFor(owner, row, state, true);
    recent.set(row.sessionId, { ...event, text: excerpt(event.text, 800), answer: event.answer && excerpt(event.answer, 1200) });
  }
  return recent;
}

export function createExecutionBridge(onError: () => void) {
  const jobs = new Map<string, { dirty: boolean; done: Promise<void> }>();
  const admissions = new Map<string, Promise<void>>();

  async function reviewNext(ports: Ports, sessionId: string) {
    const [row] = await ports.db.select({ id: messages.id, sessionId: messages.sessionId, clientId: messages.clientId,
      content: messages.content, exchange }).from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .where(and(visible, eq(messages.sessionId, sessionId), ready))
      .orderBy(sql`${messages}.rowid`).limit(1);
    ports.assertCurrent();
    if (!row) return false;
    const state: Exchange = JSON.parse(row.exchange);
    const result = !!state.inputSeen;
    const address = { parent: state.parent, rootId: state.rootId, anchor: state.anchor };
    const current = async () => {
      const link = await currentAddress(ports, sessionId);
      if (!link || link.parent !== state.parent || link.rootId !== state.rootId || link.anchor !== state.anchor) return;
      const [exists] = await ports.db.select({ id: messages.id }).from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
        .where(and(visible, eq(messages.id, row.id), eq(messages.content, row.content), ready)).limit(1);
      ports.assertCurrent();
      return exists && link;
    };
    if (await current()) {
      const event = await eventFor(ports, row, state, result);
      const decision = readExecutionDecision(await ports.review(address, event));
      const link = await current();
      if (link) {
        if (decision.goalUpdate || decision.progress) {
          const written = await updateAgentBotInput(ports, link.parent, link.anchor, meta => {
            const targets = parallelBuddyTargets(meta);
            if (!targets.some(target => target.rootId === link.rootId && !target.intent)) return;
            return { ...meta, targets: targets.map(target => target.rootId !== link.rootId ? target : {
              ...target, ...(decision.goalUpdate && { goalUpdate: decision.goalUpdate }),
              ...(decision.progress && { executionNote: { sessionId, progress: decision.progress, at: Date.now() } }),
            }) };
          });
          if (written) ports.notify(link.botId);
        }
        if (decision.reply) {
          const id = agentBotPublicationId(link.rootId, row.id, event.source);
          await ports.publish(address, id, decision.reply.trim(), async () => Boolean(await current()));
        }
      }
    }
    const path = result ? '$.agentBotExchange.resultSeen' : '$.agentBotExchange.inputSeen';
    await drizzleForWrite(ports.client, ports.assertCurrent).update(messages)
      .set({ agentMeta: sql`json_set(${duplexMetaJson}, ${path}, json('true'))` })
      .where(and(eq(messages.id, row.id), ready)).returning({ id: messages.id });
    return true;
  }

  function schedule(ports: Ports, sessionId: string) {
    const job = jobs.get(sessionId);
    if (job) { job.dirty = true; return job.done; }
    const next = { dirty: false, done: Promise.resolve() };
    jobs.set(sessionId, next);
    next.done = (async () => {
      do {
        next.dirty = false;
        while (await reviewNext(ports, sessionId)) ports.assertCurrent();
      } while (next.dirty);
    })().catch(onError).finally(() => jobs.delete(sessionId));
    return next.done;
  }

  async function record(ports: Ports, sessionId: string, inputId: string, turnInputIds: readonly string[]) {
    const link = await currentAddress(ports, sessionId);
    if (!link || link.assignments.includes(inputId)) return;
    const state: Exchange = { parent: link.parent, rootId: link.rootId, anchor: link.anchor,
      ...(turnInputIds.some(id => link.assignments.includes(id)) && { mixed: true }) };
    const [changed] = await drizzleForWrite(ports.client, ports.assertCurrent).update(messages)
      .set({ agentMeta: sql`json_set(coalesce(${duplexMetaJson}, '{}'), '$.agentBotExchange', json(${JSON.stringify(state)}))` })
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, inputId), eq(messages.role, 'user'),
        isNull(messages.rewindAt), isNull(exchange))).returning({ id: messages.id });
    if (changed) void schedule(ports, sessionId);
  }

  function accept(ports: Ports, sessionId: string, inputId: string, turnInputIds: readonly string[]) {
    const key = JSON.stringify([sessionId, inputId]);
    const pending = admissions.get(key);
    if (pending) return pending;
    const work = record(ports, sessionId, inputId, turnInputIds).finally(() => admissions.delete(key));
    admissions.set(key, work);
    return work;
  }

  async function finish(ports: Ports, sessionId: string, inputId: string, terminal: NonNullable<Exchange['terminal']>) {
    await admissions.get(JSON.stringify([sessionId, inputId]));
    const filter = and(eq(messages.sessionId, sessionId), eq(messages.clientId, inputId),
      eq(messages.role, 'user'), isNull(messages.rewindAt), sql`${exchange} is not null`);
    const [row] = await ports.db.select({ exchange }).from(messages).where(filter).limit(1);
    ports.assertCurrent();
    if (!row) return false;
    const state: Exchange = JSON.parse(row.exchange);
    if (!state.terminal) {
      await drizzleForWrite(ports.client, ports.assertCurrent).update(messages)
        .set({ agentMeta: sql`json_set(${duplexMetaJson}, '$.agentBotExchange.terminal', json(${JSON.stringify(terminal)}),
          '$.agentBotExchange.resultSeen', json(${state.mixed ? 'true' : 'null'}))` })
        .where(and(filter, sql`json_extract(${exchange}, '$.terminal') is null`)).returning({ id: messages.id });
      void schedule(ports, sessionId);
    }
    return !state.mixed;
  }

  async function recover(ports: Ports) {
    const rows = await ports.db.selectDistinct({ sessionId: messages.sessionId, inputId: messages.clientId, exchange }).from(botDelegations)
      .innerJoin(messages, eq(messages.sessionId, botDelegations.childSessionId))
      .innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .where(and(visible, or(ready, sql`${exchange} is not null and json_extract(${exchange}, '$.mixed') is null
        and json_extract(${exchange}, '$.terminal') is null`)));
    ports.assertCurrent();
    for (const { sessionId, inputId, exchange: raw } of rows) {
      const state: Exchange = JSON.parse(raw);
      if (!state.terminal && !state.mixed && await readExecutionAnswer(ports.db, sessionId, inputId)) {
        ports.assertCurrent();
        await finish(ports, sessionId, inputId, { activeInputId: inputId, outcome: 'completed' });
      } else if (!state.inputSeen || state.terminal) {
        void schedule(ports, sessionId);
      }
    }
  }

  return { accept, finish, recover, idle: (sessionId: string) => jobs.get(sessionId)?.done };
}
