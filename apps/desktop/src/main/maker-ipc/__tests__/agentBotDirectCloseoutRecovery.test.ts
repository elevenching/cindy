import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { AgentBotActivityCloseout, AgentBotCloseoutItem } from '../../../shared/agentBotActivities.js';
import { agentBotActivityRouteKey } from '../../../shared/botDmThread.js';
import { BUDDY_ACTIVITY_CHECKPOINT_PREFIX } from '../../../shared/buddyActivity.js';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import { readBuddyActivityCheckpoint } from '../botTaskCoordination.js';
import { createBuddyActivityService } from '../buddyActivity.js';
import { readAgentBotActivityInbox, writeAgentBotActivityCloseout } from '../agentBotActivityInbox.js';
import { closeoutInventoryBlockers, createAgentBotCloseoutRuntime, readCloseoutResumeReceipt, type CloseoutExecution, type CloseoutInventory } from '../agentBotCloseoutRuntime.js';
import { agentBotPublicationId } from '../agentBotLedger.js';
import type { DuplexCloseoutCheckpoint } from '../buddyActivity.js';

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));

let sqlite: Database.Database;
let db: ReturnType<typeof createDrizzleProxy>;

beforeAll(() => {
  sqlite = new Database(':memory:');
  const read = (migration: string) => readFileSync(new URL('../../../../drizzle/' + migration, import.meta.url), 'utf8');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, remote_host_id TEXT, agent_device_id TEXT, title TEXT, cleared_at INTEGER, list_preview TEXT, list_preview_role TEXT, created_by_session TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT,
      content TEXT, agent_meta TEXT, tool_use_id TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, canonical_session_id TEXT, status TEXT, current_version INTEGER DEFAULT 1);
    CREATE TABLE bot_profile_versions (bot_id TEXT, version INTEGER, capabilities_json TEXT);
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, archived_at INTEGER, route_key TEXT);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT, created_at INTEGER, completed_at INTEGER);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT, status TEXT, execution_device_id TEXT, created_at INTEGER);
  `);
  sqlite.exec(read('0103_bot_mode.sql').split('--> statement-breakpoint')[0]!);
  sqlite.exec(read('0127_bot_group_task_posts.sql'));
  const transport = {
    send: async (op: string, input: { sql: string; params: unknown[] }) => {
      const stmt = sqlite.prepare(input.sql);
      if (op === 'rawAll') return stmt.raw().all(...input.params);
      if (op === 'rawGet') return stmt.raw().get(...input.params);
      throw new Error('Unexpected DB operation: ' + op);
    },
  } as DbTransport;
  db = createDrizzleProxy(transport);
});

beforeEach(() => {
  sqlite.exec(`
    DELETE FROM messages;
    DELETE FROM orca_workers; DELETE FROM orca_teams;
    DELETE FROM bot_delegations; DELETE FROM bot_session_links; DELETE FROM bot_profile_versions; DELETE FROM bot_profiles; DELETE FROM sessions;
    INSERT INTO sessions(id,source,status) VALUES ('lead','bot','active');
    INSERT INTO bot_profiles(id,canonical_session_id,status) VALUES ('bot','lead','active');
    INSERT INTO bot_session_links(session_id,bot_id,role,archived_at) VALUES ('lead','bot','canonical',NULL);
    INSERT INTO bot_profile_versions VALUES ('bot',1,'{"workMode":"agent-duplex"}');
  `);
});

afterAll(() => sqlite.close());

type Scenario = 'completed' | 'duplicate report' | 'closeout incomplete' | 'explicit failed report' | 'native failure' | 'interruption' | 'missing report';

const ROOT_INPUT = 'root-input';
const ROOT_ID = ROOT_INPUT;
const CLOSEOUT_INPUT = 'closeout-input';
const LANE_ID = 'closeout-lane';
const PERMISSION_MODE = 'ask';
const EXECUTION_INPUT_PREFIX = 'buddy-activity:dispatch:';

function meta(target: Record<string, unknown>, state: 'running' | 'completed' | 'failed' = 'completed', extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    buddyParallel: { surface: 'agent-duplex', rootId: ROOT_ID, rootInputId: ROOT_ID, state, targets: [target] },
    ...extra,
  });
}

function insertMessage(id: string, sessionId: string, clientId: string, role: string, content: unknown, agentMeta: unknown, createdAt: number) {
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?,?,?,?,?,?,?)`).run(id, sessionId, clientId, role, JSON.stringify(content), JSON.stringify(agentMeta), createdAt);
}

function readRootMeta(): Record<string, unknown> {
  const row = sqlite.prepare("SELECT agent_meta FROM messages WHERE session_id='lead' AND client_id=?").get(ROOT_ID) as { agent_meta: string } | undefined;
  return row ? JSON.parse(row.agent_meta) : {};
}

function readExecutionContext(): Record<string, unknown> {
  const row = sqlite.prepare("SELECT context_refs_json FROM bot_delegations LIMIT 1").get() as { context_refs_json: string } | undefined;
  return row ? JSON.parse(row.context_refs_json) : {};
}

function visibleAssistantKindsAfter(rowid: number) {
  return (sqlite.prepare(`SELECT json_extract(agent_meta, '$.buddyParallel.messageKind') AS kind,
    content, client_id AS clientId FROM messages WHERE session_id='lead' AND role='assistant' AND rowid > ?
    AND coalesce(json_extract(agent_meta, '$.botPrivateReply'), 0) = 0 ORDER BY rowid`).all(rowid) as { kind: string | null; content: string; clientId: string }[])
    .map(row => ({ ...row, kind: row.kind ?? 'delivery', text: JSON.parse(row.content) as string }));
}

function allVisibleAssistantKinds() {
  return visibleAssistantKindsAfter(0);
}

function mustRead<T extends { ok: boolean; activity?: unknown; message?: string; errorCode?: string }>(response: T) {
  expect(response).toMatchObject({ ok: true });
  return response.activity as { id: string; sessionId: string; phase: string; revision: number; progress: string };
}

async function createRecoveryScenario(scenario: Scenario, hostOnly = false) {
  const recipient = hostOnly ? 'lead' : LANE_ID;
  const service = createBuddyActivityService();
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  let messageSeq = 0;
  const checkpointSends: Array<{ sessionId: string; message: string; clientId: string }> = [];
  const continuations: Array<{ childSessionId: string; clientId: string; internalInstruction?: true; message: string }> = [];
  const reviews: Array<{ revision: number; failed: boolean }> = [];
  const resumeCalls: DuplexCloseoutCheckpoint[] = [];
  let recovery: Promise<void> | undefined;

  const writePublish = async (sessionId: string, clientId: string, message: string, stillNeeded?: () => boolean | Promise<boolean>,
    replyToClientId?: string, duplexSources?: { rootId: string; inputIds: string[]; messageKind?: string }, internal = false) => {
    if (stillNeeded && !await stillNeeded()) throw new Error('Buddy activity delivery is no longer current.');
    const createdAt = 100_000 + (++messageSeq);
    insertMessage(randomUUID(), sessionId, clientId, 'assistant', message, {
      turnCompleted: true, assistantPhase: 'final_answer',
      ...(internal && { botPrivateReply: true }),
      ...(replyToClientId && { replyToClientId }),
      ...(duplexSources && { buddyParallel: { surface: 'agent-duplex', state: 'completed', ...duplexSources,
        messageKind: duplexSources.messageKind ?? 'delivery' } }),
    }, createdAt);
  };

  const publish = async (sessionId: string, clientId: string, message: string, stillNeeded?: () => boolean | Promise<boolean>,
    replyToClientId?: string, duplexSources?: { rootId: string; inputIds: string[]; messageKind?: string }) =>
    await writePublish(sessionId, clientId, message, stillNeeded, replyToClientId, duplexSources, false);

  const resolveDuplexLane = async (parent: string, rootId: string, pinnedLane?: string) => {
    const [link] = sqlite.prepare(`SELECT l.session_id AS id FROM bot_session_links l
      JOIN sessions s ON s.id = l.session_id WHERE l.bot_id='bot' AND l.role='thread'
      AND l.route_key=? AND l.archived_at IS NULL AND s.source='bot' AND s.status='active'`).all(agentBotActivityRouteKey(parent, rootId)) as { id: string }[];
    if (pinnedLane) return link?.id === pinnedLane ? link.id : undefined;
    return link?.id;
  };

  const inventory = async (): Promise<CloseoutInventory> => {
    const projects = await service.listDuplexProjects('lead', ports, { rootId: ROOT_ID, exhaustive: true });
    const executions: CloseoutExecution[] = [];
    for (const project of projects) {
      const [session] = sqlite.prepare('SELECT status FROM sessions WHERE id=?').all(project.sessionId) as { status: string }[];
      const deliveryVisible = Boolean(project.delivery && sqlite.prepare(`SELECT 1 FROM messages WHERE session_id='lead'
        AND client_id=? AND role='assistant' AND json_extract(agent_meta, '$.turnCompleted') = 1
        AND coalesce(json_extract(agent_meta, '$.buddyParallel.messageKind'), 'delivery') = 'delivery'`).get(project.delivery.clientId));
      const delivered = project.view.phase === 'completed' && deliveryVisible;
      const result: AgentBotCloseoutItem = delivered
        ? { sessionId: project.sessionId, title: project.view.title, state: 'retained' }
        : { sessionId: project.sessionId, title: project.view.title, state: 'pending', reason: 'delivery' };
      executions.push({
        sessionId: project.sessionId, title: project.view.title,
        activities: [{ id: project.activityId, kind: project.kind, phase: project.view.phase, revision: project.view.revision,
          deliveryId: project.delivery?.clientId, deliveryVisible }],
        status: session?.status ?? null, busy: false, protected: false, worktree: { status: 'none' }, result,
      });
    }
    return { executions, temporary: [] };
  };

  const ports = {
    db, assertCurrent: () => undefined, notify: () => undefined, pending: () => false,
    directRootOpen: async (parent: string, rootId: string) => parent === 'lead' && rootId === ROOT_ID && readRootMeta().agentBotArchivedAt === undefined,
    resolveDuplexLane,
    scheduleDirectReview: (result: { revision: number; failed: boolean }) => { reviews.push(result); },
    dispatch: async (_request: unknown, sessionId: string, _message: string, bind: (sessionId: string) => Promise<void>) => {
      sqlite.prepare("INSERT INTO sessions(id,source,status,title) VALUES (?,'desktop','active','虚构执行会话')").run(sessionId);
      await bind(sessionId);
      return { ok: true as const, targetSessionId: sessionId };
    },
    send: async ({ sessionId, clientId, message }: { sessionId: string; clientId: string; message: string }) => {
      checkpointSends.push({ sessionId, message, clientId });
      return { ok: true as const, targetSessionId: sessionId };
    },
    sendDuplexContinuation: async ({ childSessionId, clientId, message, internalInstruction }: { childSessionId: string; clientId: string; message: string; internalInstruction?: true }) => {
      continuations.push({ childSessionId, clientId, message, internalInstruction });
      return { ok: true as const, targetSessionId: childSessionId };
    },
    publish,
    resumeDuplexCloseout: (checkpoint: DuplexCloseoutCheckpoint, _sendOrdinary: () => Promise<unknown>) => {
      resumeCalls.push(checkpoint);
      recovery = (async () => {
        const [item] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: ROOT_ID },
          { botId: 'bot', clearedAt: null }, await service.listDuplexProjects('lead', ports, { rootId: ROOT_ID, exhaustive: true }), () => false);
        const resumed = readCloseoutResumeReceipt({ ...item, sessionId: item.sessionId ?? 'lead' }, checkpoint.authorization, PERMISSION_MODE);
        if (!resumed) throw new Error('closeout resume receipt was rejected');
        if (hostOnly) {
          expect(await readBuddyActivityCheckpoint(db, 'lead', checkpoint.clientId, checkpoint.coordination)).toBe('covered');
          expect(await readBuddyActivityCheckpoint(db, 'lead', checkpoint.clientId, checkpoint.coordination, 'wrong')).toBe('covered');
        }
        if (await readBuddyActivityCheckpoint(db, recipient, checkpoint.clientId, checkpoint.coordination, ROOT_ID) !== 'ready') {
          throw new Error('closeout checkpoint was not ready');
        }
        const runtime = createAgentBotCloseoutRuntime({
          receipt: { ...resumed, phase: 'working', cleanupFingerprint: undefined, failure: undefined, stagedInputId: undefined },
          request: { inputId: checkpoint.clientId, permissionMode: PERMISSION_MODE },
          hostWillRecycle: true,
          list: inventory,
          recycle: async () => [],
          persist: async next => {
            if (!await writeAgentBotActivityCloseout(owner, 'lead', ROOT_ID, next)) throw new Error('closeout receipt changed');
          },
        });
        const checkpointPorts = { ...ports, assertOwnerCurrent: () => undefined, dispatch: async () => { throw new Error('A closeout checkpoint cannot dispatch.'); },
          publish: async (sessionId: string, clientId: string, message: string, stillNeeded?: () => boolean | Promise<boolean>,
            replyToClientId?: string, duplexSources?: { rootId: string; inputIds: string[]; messageKind?: string }) =>
            await writePublish(sessionId, clientId, message, stillNeeded, replyToClientId, duplexSources, true),
        };
        await service.run({ sessionId: 'lead', coordination: checkpoint.coordination, duplex: { rootId: ROOT_ID, inputIds: [], laneSessionId: recipient } },
          { action: 'read', activity_id: checkpoint.activityId }, checkpointPorts);
        await service.run({ sessionId: 'lead', coordination: checkpoint.coordination, duplex: { rootId: ROOT_ID, inputIds: [], laneSessionId: recipient } },
          { action: 'publish', activity_id: checkpoint.activityId, expected_revision: checkpoint.coordination.runSequence,
            conclusion: 'Verified closeout result', evidence: 'Verified delivery and temporary inventory' }, checkpointPorts);
        const goalStatus = scenario === 'closeout incomplete' ? 'incomplete' : undefined;
        const committed = await runtime.invoke({ action: 'commit_closeout',
          summary: scenario === 'closeout incomplete' ? '仍有未完成事项，继续保留。' : '交付、核对和资源检查已完成。',
          ...(goalStatus === 'incomplete' ? { goal_status: 'incomplete' as const, retained_note: '保留后续跟进项。' } : {}),
        }, () => undefined);
        if (!committed.ok) throw new Error('commit_closeout rejected: ' + JSON.stringify(committed));
        const latest = await service.listDuplexProjects('lead', ports, { rootId: ROOT_ID, exhaustive: true });
        const observed = { ...runtime.receipt(), phase: 'pending' as const, cleanupFingerprint: 'cleanup-fp', failure: undefined };
        if (!await writeAgentBotActivityCloseout(owner, 'lead', ROOT_ID, observed)) throw new Error('observed closeout rejected');
        const ready = { ...observed, phase: 'ready' as const };
        if (!await writeAgentBotActivityCloseout(owner, 'lead', ROOT_ID, ready)) throw new Error('ready closeout rejected');
        const written = await writeAgentBotActivityCloseout(owner, 'lead', ROOT_ID, { ...ready, phase: 'completed' }, {
          clearedAt: null, botId: 'bot', replyId: '', sourceId: CLOSEOUT_INPUT, inputRevision: observed.inputRevision,
          beforeWrite: () => undefined,
          executions: latest.map(project => ({ activityId: project.activityId, sessionId: project.sessionId, revision: project.view.revision })),
        });
        if (!written) throw new Error('completed closeout guard rejected');
        const receiptText = ['收尾回执', ...(ready.summary ? [ready.summary] : []), ...(ready.retainedNote ? [ready.retainedNote] : [])].join('\n\n');
        await writePublish('lead', ready.resultId!, receiptText, undefined, CLOSEOUT_INPUT,
          { rootId: ROOT_ID, inputIds: [CLOSEOUT_INPUT], messageKind: 'closeout' });
      })();
    },
  };

  insertMessage('root-row', 'lead', ROOT_INPUT, 'user', { text: '请完成虚构核算任务。' },
    { buddyParallel: { surface: 'agent-duplex', rootId: ROOT_ID, rootInputId: ROOT_ID, state: 'completed',
      targets: [{ rootId: ROOT_ID, state: 'completed', new: { kind: 'question', goal: '虚构核算收尾验证' } }] } }, 10);

  const task = mustRead(await service.run({ sessionId: 'lead', requestId: ROOT_INPUT, parallelReplyToClientId: ROOT_INPUT,
    duplex: { rootId: ROOT_ID, inputIds: [ROOT_INPUT], direct: true } },
  { action: 'dispatch', key: 'direct-closeout', title: '虚构核算收尾验证', message: '只查不改，完成虚构核算。' }, ports));
  const executionSession = task.sessionId;
  const dispatchInput = EXECUTION_INPUT_PREFIX + task.id;
  mustRead(await service.run({ sessionId: executionSession, inputId: dispatchInput }, {
    action: 'report', activity_id: task.id, expected_revision: task.revision, phase: 'completed',
    progress: '已核对虚构结果', conclusion: '虚构结果正确', evidence: '逐一核对虚构数据',
  }, ports));
  await service.onTerminal({ sessionId: executionSession, inputId: dispatchInput, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  const initialDirect = reviews.at(-1)!;
  expect(await service.resolveDirectResult({ ...initialDirect, parent: 'lead', sessionId: executionSession, rootId: ROOT_ID,
    activityId: task.id, title: '虚构核算收尾验证', inputIds: [ROOT_INPUT], conclusion: '虚构结果正确', evidence: '逐一核对虚构数据' }, '已核对完成，虚构结果正确。', ports)).toBe(true);

  if (!hostOnly) {
    sqlite.prepare("INSERT INTO sessions(id,source,status,title) VALUES (?,'bot','active','虚构收尾会话')").run(LANE_ID);
    sqlite.prepare("INSERT INTO bot_session_links(session_id,bot_id,role,archived_at,route_key) VALUES (?,'bot','thread',NULL,?)")
      .run(LANE_ID, agentBotActivityRouteKey('lead', ROOT_ID));
  }
  insertMessage('closeout-row', 'lead', CLOSEOUT_INPUT, 'user', { text: '收尾' },
    meta({ rootId: ROOT_ID, state: 'completed', intent: 'closeout_only' }), 30);
  const closeoutInputRowid = sqlite.prepare('SELECT rowid FROM messages WHERE client_id=?').pluck().get(CLOSEOUT_INPUT) as number;

  const projects = await service.listDuplexProjects('lead', ports, { rootId: ROOT_ID, exhaustive: true });
  const [inboxItem] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: ROOT_ID },
    { botId: 'bot', clearedAt: null }, projects, () => false);
  expect(inboxItem?.sessionId).toBe(hostOnly ? null : LANE_ID);
  const closeoutId = 'closeout-direct-' + scenario.replace(/\s+/g, '-');
  const resultId = agentBotPublicationId(ROOT_ID, CLOSEOUT_INPUT, 'layered-closeout');
  const initialReceipt: AgentBotActivityCloseout = { updatedAt: inboxItem!.updatedAt!, inputRevision: inboxItem!.inputRevision!,
    id: closeoutId, phase: 'working', mode: 'agent', items: [], resultId, resultSourceId: CLOSEOUT_INPUT };
  expect(await writeAgentBotActivityCloseout(owner, 'lead', ROOT_ID, initialReceipt)).toBe(true);
  const initialRuntime = createAgentBotCloseoutRuntime({
    receipt: initialReceipt, request: { inputId: 'closeout-turn-' + scenario, permissionMode: PERMISSION_MODE }, hostWillRecycle: true,
    list: inventory, recycle: async () => [], persist: async next => {
      expect(await writeAgentBotActivityCloseout(owner, 'lead', ROOT_ID, next)).toBe(true);
    },
  });
  expect(await initialRuntime.invoke({ action: 'inspect_closeout' }, () => undefined)).toMatchObject({ ok: true });
  const current = mustRead(await service.run({ sessionId: executionSession }, { action: 'read' }, ports));
  const authorization = { closeoutId, laneSessionId: recipient, permissionMode: PERMISSION_MODE, sourceClientId: CLOSEOUT_INPUT };
  expect(await initialRuntime.continueExecution(async markDispatched => {
    markDispatched();
    const accepted = await service.appendDuplexGoals({
      id: task.id, parentSessionId: 'lead', childSessionId: executionSession, rootId: ROOT_ID, inputIds: [], sourceClientId: CLOSEOUT_INPUT,
    }, 'Verify delivery and close out only the current execution.', ports, undefined, {
      forceContinue: true, expectedRevision: current.revision, closeoutAuthorization: authorization,
    });
    return accepted ? { ok: true, message: 'The original execution accepted the closeout request. Its start and result are unconfirmed. End this turn so closeout can resume from its report.' }
      : { ok: false, errorCode: 'DELIVERY_UNCONFIRMED', message: 'The continuation was not confirmed.' };
  })).toMatchObject({ ok: true });
  expect(await writeAgentBotActivityCloseout(owner, 'lead', ROOT_ID, { ...initialRuntime.receipt(), phase: 'pending' })).toBe(true);
  const continuation = continuations.at(-1)!;
  expect(continuation.internalInstruction).toBe(true);
  expect(continuation.message).toContain('Verify delivery and close out');
  expect(continuation.message.startsWith(UI_ACTION_TRIGGER_PREFIX)).toBe(false);
  const assigned = mustRead(await service.run({ sessionId: executionSession, inputId: continuation.clientId }, { action: 'read' }, ports));
  const report = { action: 'report' as const, activity_id: task.id, expected_revision: assigned.revision, phase: 'completed' as const,
    progress: '已核对交付和资源', conclusion: '虚构收尾核对完成', evidence: '交付与暂存均已核对' };

  let continuationOutcome: 'completed' | 'failed' | 'interrupted' = 'completed';
  if (scenario === 'explicit failed report') {
    const failed = await service.run({ sessionId: executionSession, inputId: continuation.clientId }, {
      action: 'report', activity_id: task.id, expected_revision: assigned.revision, phase: 'failed', progress: '明确未完成：资料不足',
    }, ports);
    expect(failed.ok).toBe(true);
    continuationOutcome = 'completed';
  } else if (scenario === 'native failure') {
    continuationOutcome = 'failed';
  } else if (scenario === 'missing report') {
    continuationOutcome = 'completed';
  } else if (scenario === 'interruption') {
    const reported = await service.run({ sessionId: executionSession, inputId: continuation.clientId }, report, ports);
    expect(reported.ok).toBe(true);
    continuationOutcome = 'interrupted';
  } else {
    const reported = await service.run({ sessionId: executionSession, inputId: continuation.clientId }, report, ports);
    expect(reported.ok).toBe(true);
    if (scenario === 'duplicate report') {
      const duplicate = await service.run({ sessionId: executionSession, inputId: continuation.clientId }, report, ports);
      expect(duplicate.ok).toBe(true);
    }
    continuationOutcome = 'completed';
  }

  await service.onTerminal({ sessionId: executionSession, inputId: continuation.clientId, senderSessionId: 'lead',
    outcome: continuationOutcome, blocked: () => false }, ports);
  await vi.waitFor(() => {
    if (recovery) return;
    if (checkpointSends.length) return;
  });
  if (recovery) await recovery;
  return { service, ports, owner, task, executionSession, continuation, inboxItem, closeoutId, resultId,
    closeoutInputRowid, resumeCalls, checkpointSends, reviews, visibleAfterCloseout: () => visibleAssistantKindsAfter(closeoutInputRowid) };
}

it('resumes closeout through the host without a thread or duplicate main-chat delivery', async () => {
  const flow = await createRecoveryScenario('duplicate report', true);
  expect(flow.resumeCalls).toHaveLength(1);
  expect(flow.checkpointSends).toHaveLength(0);
  expect(flow.visibleAfterCloseout().map(item => item.kind)).toEqual(['closeout']);
  expect(readRootMeta().agentBotCloseout).toMatchObject({ phase: 'completed' });
  expect(sqlite.prepare("SELECT count(*) FROM bot_session_links WHERE role='thread'").pluck().get()).toBe(0);
});

it.each(['native failure', 'missing report', 'interruption', 'explicit failed report'] as const)(
  'keeps host closeout pending and exposes one actionable notice after %s', async scenario => {
    const flow = await createRecoveryScenario(scenario, true);
    expect(flow.resumeCalls).toHaveLength(0);
    expect(flow.checkpointSends).toHaveLength(0);
    expect(flow.visibleAfterCloseout().map(item => item.kind)).toEqual(['attention']);
    expect(readRootMeta().agentBotCloseout).toMatchObject({ phase: 'pending' });
    expect(readRootMeta().agentBotArchivedAt).toBeUndefined();
  },
);

it.each(['completed', 'duplicate report', 'closeout incomplete'] as const)(
  'completes a delayed direct closeout automatically with one formal receipt and no archive after %s', async scenario => {
    const f = await createRecoveryScenario(scenario);
    expect(f.resumeCalls).toHaveLength(1);
    expect(f.reviews).toHaveLength(1);
    expect(f.checkpointSends).toHaveLength(0);
    expect(f.continuation.internalInstruction).toBe(true);
    const rootMeta = readRootMeta();
    const closeout = rootMeta.agentBotCloseout as AgentBotActivityCloseout;
    expect(closeout).toMatchObject({ id: f.closeoutId, phase: 'completed', mode: 'agent',
      ...(scenario === 'closeout incomplete' ? { goalStatus: 'incomplete', summary: '仍有未完成事项，继续保留。', retainedNote: '保留后续跟进项。' }
        : { summary: '交付、核对和资源检查已完成。' }) });
    expect(rootMeta.agentBotArchivedAt).toBeUndefined();
    const visible = f.visibleAfterCloseout();
    expect(visible.map(item => item.kind)).toEqual(['closeout']);
    expect(visible[0]!.clientId).toBe(f.resultId);
    expect(visible[0]!.text).toContain(closeout.summary!);
    const closeoutMessages = allVisibleAssistantKinds().filter(item => item.kind === 'closeout');
    expect(closeoutMessages).toHaveLength(1);
    const execution = readExecutionContext();
    expect(execution.phase).toBe('completed');
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(f.executionSession)).toBe('active');
    expect(await readBuddyActivityCheckpoint(db, LANE_ID,
      BUDDY_ACTIVITY_CHECKPOINT_PREFIX + f.task.id + ':' + f.resumeCalls[0]!.coordination.runSequence, f.resumeCalls[0]!.coordination))
      .toBe('covered');
  },
);

it.each(['explicit failed report', 'native failure', 'interruption', 'missing report'] as const)(
  'keeps direct closeout pending without a false receipt after %s', async scenario => {
    const f = await createRecoveryScenario(scenario);
    expect(f.resumeCalls).toHaveLength(0);
    expect(f.reviews).toHaveLength(1);
    expect(f.checkpointSends).toHaveLength(1);
    expect(f.checkpointSends[0]!.sessionId).toBe(LANE_ID);
    const closeout = readRootMeta().agentBotCloseout as AgentBotActivityCloseout;
    expect(closeout).toMatchObject({ id: f.closeoutId, phase: 'pending' });
    expect(readRootMeta().agentBotArchivedAt).toBeUndefined();
    expect(f.visibleAfterCloseout()).toEqual([]);
    expect(allVisibleAssistantKinds().filter(item => item.kind === 'closeout')).toHaveLength(0);
    const execution = readExecutionContext();
    expect(execution.phase).toBe(scenario === 'explicit failed report' || scenario === 'native failure' ? 'failed' : 'reviewing');
    if (scenario === 'interruption') expect(execution.checkpoint).toMatchObject({ nativeFailure: true });
    if (scenario === 'missing report') expect(execution.reportHash).toBeUndefined();
    if (scenario === 'native failure') expect(execution.missingReceipt).toMatchObject({ nativeFailure: true });
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(f.executionSession)).not.toBe('archived');
    expect(closeoutInventoryBlockers(await inventoryFor(f), closeout.items ?? [])).not.toEqual([]);
  },
);

async function inventoryFor(f: Awaited<ReturnType<typeof createRecoveryScenario>>): Promise<CloseoutInventory> {
  const projects = await f.service.listDuplexProjects('lead', f.ports, { rootId: ROOT_ID, exhaustive: true });
  const executions: CloseoutExecution[] = projects.map(project => ({
    sessionId: project.sessionId, title: project.view.title,
    activities: [{ id: project.activityId, kind: project.kind, phase: project.view.phase, revision: project.view.revision,
      deliveryId: project.delivery?.clientId, deliveryVisible: Boolean(project.delivery && sqlite.prepare(`SELECT 1 FROM messages
        WHERE session_id='lead' AND client_id=? AND role='assistant' AND json_extract(agent_meta, '$.turnCompleted') = 1`)
        .get(project.delivery.clientId)) }],
    status: sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(project.sessionId) as string ?? null,
    busy: false, protected: false, worktree: { status: 'none' },
    result: { sessionId: project.sessionId, title: project.view.title, state: 'pending', reason: 'delivery' },
  }));
  return { executions, temporary: [] };
}

it('only reconciles a delegated running input with its exact visible delivery under the same input revision', async () => {
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  const target = { rootId: ROOT_ID, state: 'running', delegated: true };
  insertMessage('root', 'lead', ROOT_ID, 'user', 'check', JSON.parse(meta(target, 'running')), 1);
  const revision = String((sqlite.prepare("select rowid as n from messages where id='root'").get() as { n: number }).n) + ':1';
  const receipt = { id: 'r', phase: 'completed' as const, updatedAt: 1, inputRevision: revision, items: [] };
  const commit = () => writeAgentBotActivityCloseout(owner, 'lead', ROOT_ID, receipt, {
    botId: 'bot', clearedAt: null, inputRevision: revision, beforeWrite() {},
    corrections: [{ input: ROOT_ID, delivery: 'delivery' }],
  });
  expect(await commit()).toBe(false);
  const proof = (replyToClientId: string) => JSON.stringify({ replyToClientId, turnCompleted: true,
    buddyParallel: { rootId: ROOT_ID, messageKind: 'delivery' } });
  insertMessage('answer', 'lead', 'delivery', 'assistant', 'checked', JSON.parse(proof('other')), 2);
  expect(await commit()).toBe(false);
  sqlite.prepare("update messages set agent_meta=? where id='answer'").run(proof(ROOT_ID));
  expect(await commit()).toBe(true);
  sqlite.prepare("update messages set rewind_at=3 where id='answer'").run();
  expect(await commit()).toBe(false);
  sqlite.prepare("update messages set rewind_at=null where id='answer'").run();
  sqlite.prepare("update messages set agent_meta=? where id='root'").run(meta({ ...target, delegated: false }, 'running'));
  expect(await commit()).toBe(false);
  sqlite.prepare("update messages set agent_meta=? where id='root'").run(meta(target, 'running'));
  insertMessage('new', 'lead', 'next', 'user', 'more work', JSON.parse(meta(target, 'running')), 4);
  expect(await commit()).toBe(false);
});
