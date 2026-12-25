import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import { archiveIdleAgentBotActivity } from '../../localDb/worker/opHandlers/agentBotIdleArchiveTx.js';
import { BUDDY_ALREADY_ARCHIVED_SQL, BUDDY_ARCHIVE_GUARD_SQL, EXECUTION_ID } from '../../task-management/buddyArchiveGuard.js';
import { collectAgentBotStartupWork } from '../agentBotStartupRecovery.js';
import { readAgentBotLifecycle, readAgentBotLifecycles, readAgentBotArchiveTime, readAgentBotActivityInbox, writeAgentBotActivityArchive } from '../agentBotActivityInbox.js';
import { createBuddyActivityService } from '../buddyActivity.js';
import { readBuddyActivityCheckpoint } from '../botTaskCoordination.js';
import { BUDDY_ACTIVITY_CHECKPOINT_PREFIX } from '../../../shared/buddyActivity.js';
import { agentBotActivityRouteKey } from '../../../shared/botDmThread.js';

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));

let sqlite: Database.Database;
let db: ReturnType<typeof createDrizzleProxy>;
beforeAll(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, remote_host_id TEXT, agent_device_id TEXT,
      title TEXT, cleared_at INTEGER, list_preview TEXT, list_preview_role TEXT, created_by_session TEXT,
      side_chat_close_pending INTEGER DEFAULT 0, orca_role TEXT, orca_remote_lead TEXT,
      user_send_at INTEGER, active_turn_started_at INTEGER, last_turn_ended_at INTEGER,
      archived_at INTEGER, working_dir TEXT, worktree_path TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT,
      content TEXT, agent_meta TEXT, tool_use_id TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, canonical_session_id TEXT, status TEXT, current_version INTEGER DEFAULT 1);
    CREATE TABLE bot_profile_versions (bot_id TEXT, version INTEGER, capabilities_json TEXT);
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, archived_at INTEGER, route_key TEXT, profile_version INTEGER);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT, created_at INTEGER, completed_at INTEGER);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT, status TEXT, execution_device_id TEXT, created_at INTEGER);
    CREATE TABLE shared_task_events (session_id TEXT, kind TEXT, terminal INTEGER);
    CREATE TABLE schedules (target_session_id TEXT, status TEXT);
    CREATE TABLE session_goals (session_id TEXT, status TEXT);
    CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT);
  `);
  const read = (migration: string) => readFileSync(new URL('../../../../drizzle/' + migration, import.meta.url), 'utf8');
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
    DELETE FROM messages; DELETE FROM orca_workers; DELETE FROM orca_teams; DELETE FROM shared_task_events;
    DELETE FROM schedules; DELETE FROM agent_input_queue_snapshots;
    DELETE FROM bot_delegations; DELETE FROM bot_session_links; DELETE FROM bot_profile_versions; DELETE FROM bot_profiles; DELETE FROM sessions;
    INSERT INTO sessions(id,source,status,created_by_session) VALUES ('lead','bot','active',NULL), ('lane','bot','active',NULL);
    INSERT INTO bot_profiles(id,canonical_session_id,status) VALUES ('bot','lead','active');
    INSERT INTO bot_session_links(session_id,bot_id,role,archived_at,route_key,profile_version)
      VALUES ('lead','bot','canonical',NULL,NULL,1), ('lane','bot','thread',NULL,'agent-bot-activity:lead:root',1);
    INSERT INTO bot_profile_versions VALUES ('bot',1,'{"workMode":"agent-duplex"}');
  `);
});
afterAll(() => sqlite.close());

it('settles the lifecycle source input with archive so pending/changed closeout cannot re-enter startup recovery or late callbacks', async () => {
  const rootId = 'root';
  const sourceId = 'source';
  const executionId = 'exec';
  sqlite.prepare("INSERT INTO sessions(id,source,status,created_by_session,archived_at) VALUES (?,'desktop','active',?,NULL)")
    .run(executionId, JSON.stringify({ kind: 'session', sessionId: 'lead' }));
  const closeout = {
    id: 'closeout-1', phase: 'pending', mode: 'agent', failure: 'changed', updatedAt: 50, inputRevision: '10:1',
    preserveDirtyWorktrees: true, stagedInputId: 'staged-input', stagedPermissionMode: 'ask',
    cleanupFingerprint: 'fp', summary: 'checked; temporary recycled; safe to archive',
    items: [{ sessionId: 'lane', title: 'Activity', resource: 'runtime', state: 'recycled' },
      { sessionId: 'lane', resource: 'temporary', title: 'Temporary', state: 'recycled' }],
  };
  const lifecycle = { version: 1, rootId, goal: 'archive', phase: 'archived', requestId: sourceId,
    trigger: 'pinned', cleanup: true, sourceMessageId: sourceId, ownerText: '收尾、归档', requestedAt: 10, updatedAt: 60,
    attempts: 1, receiptPublishedAt: 60, receiptMessageId: 'lifecycle-receipt-1' };
  const rootMeta = JSON.stringify({ buddyParallel: { rootId, state: 'completed', surface: 'agent-duplex' }, agentBotCloseout: closeout, agentBotLifecycle: lifecycle });
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('root', 'lead', ?, 'user', '{}', ?, 10)").run(rootId, rootMeta);
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('source', 'lead', ?, 'user', '{}', ?, 20)")
    .run(sourceId, JSON.stringify({ buddyParallel: { rootId, rootInputId: rootId, surface: 'agent-duplex', state: 'running', targets: [{ rootId, state: 'running', intent: 'closeout' }] } }));
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('receipt-msg', 'lead', 'lifecycle-receipt-1', 'assistant', '已收尾并归档', ?, 60)")
    .run(JSON.stringify({ turnCompleted: true, buddyParallel: { rootId, inputIds: [sourceId], messageKind: 'closeout', surface: 'agent-duplex', state: 'completed' } }));
  const context = {
    version: 1, kind: 'project', requestHash: 'h', phase: 'running',
    duplex: { rootId, inputIds: [sourceId], delivery: 1, laneSessionId: 'lane', activeAssignmentIds: ['buddy-activity:continue:closeout-1:1'] },
    assignmentSenderId: 'lead', assignmentInputId: 'buddy-activity:continue:closeout-1:1',
    closeoutContinuation: { authorization: { closeoutId: 'closeout-1', laneSessionId: 'lane', permissionMode: 'ask', sourceClientId: sourceId }, assignmentInputId: 'buddy-activity:continue:closeout-1:1' },
    checkpoint: { sessionId: 'lane', ready: true }, missingReceipt: { inputId: 'x', needsAction: true },
    continuation: { inputId: 'x', senderSessionId: 'lead' }, signal: { revision: 1, progress: 'p' },
    heldTerminal: { inputId: 'x' }, workerWait: { workers: [] }, startupPaused: true,
  };
  sqlite.prepare(`INSERT INTO bot_delegations(id,run_sequence,child_session_id,parent_session_id,requesting_bot_id,objective,created_at,updated_at,status,context_refs_json)
    VALUES ('activity:closeout-1',1,?,?, 'bot','test',1,1,'running',?)`).run(executionId, 'lead', JSON.stringify(context));
  const beforeArchivePending = await collectAgentBotStartupWork({ db, assertCurrent() {} }, Date.now() + 1000, new Map(), {
    reconcile: async () => {}, hasAnswer: async () => false, isShadowed: () => false,
  });
  expect([...beforeArchivePending.pending.keys()]).toEqual([agentBotActivityRouteKey('lead', rootId)]);
  const result = archiveIdleAgentBotActivity(sqlite, {
    parent: 'lead', botId: 'bot', rootId, rootInputId: rootId, rootMeta, clearedAt: null,
    lane: { id: 'lane', route: agentBotActivityRouteKey('lead', rootId) }, cutoff: Date.now(),
    finishSessions: [executionId, 'lane'], manual: true, deferInputSettle: true, completeInputIds: [sourceId], executions: [],
  }, BUDDY_ARCHIVE_GUARD_SQL, EXECUTION_ID, BUDDY_ALREADY_ARCHIVED_SQL);
  expect(result.archived).toBe(true);
  expect(result.sessions).toEqual([executionId, 'lane']);
  const storedRoot = JSON.parse((sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root'").get() as { agent_meta: string }).agent_meta);
  expect(storedRoot.agentBotArchivedAt).toBeTypeOf('number');
  expect(storedRoot.agentBotCloseout).toMatchObject({ phase: 'pending', failure: 'changed', summary: closeout.summary });
  expect(storedRoot.agentBotLifecycle).toMatchObject({ phase: 'archived', receiptPublishedAt: 60 });
  expect(readAgentBotLifecycle(storedRoot.agent_meta ?? storedRoot, rootId)).toMatchObject({ phase: 'archived' });
  expect(readAgentBotLifecycles(storedRoot)).toMatchObject([{ phase: 'archived' }]);
  expect(readAgentBotLifecycles(storedRoot).filter(r => ['pending', 'cleaning', 'archiving'].includes(r.phase))).toEqual([]);
  const storedSource = JSON.parse((sqlite.prepare("SELECT agent_meta FROM messages WHERE id='source'").get() as { agent_meta: string }).agent_meta);
  expect(storedSource.buddyParallel.state).toBe('completed');
  expect(storedSource.buddyParallel.targets[0]).toMatchObject({ state: 'completed', intent: 'closeout' });
  expect(sqlite.prepare("SELECT COUNT(*) AS n FROM messages WHERE role='assistant'").get()).toEqual({ n: 1 });
  expect(sqlite.prepare("SELECT status, archived_at FROM sessions WHERE id IN (?, 'lane') ORDER BY id").all(executionId))
    .toEqual([{ status: 'archived', archived_at: expect.any(Number) }, { status: 'archived', archived_at: expect.any(Number) }]);
  const storedCtx = JSON.parse((sqlite.prepare("SELECT context_refs_json FROM bot_delegations WHERE id='activity:closeout-1'").get() as { context_refs_json: string }).context_refs_json);
  expect(storedCtx.manualClosedAt).toBeTypeOf('number');
  expect(storedCtx.phase).toBe('failed');
  for (const removed of ['closeoutContinuation', 'checkpoint', 'missingReceipt', 'continuation', 'signal', 'heldTerminal', 'workerWait', 'startupPaused']) expect(storedCtx[removed]).toBeUndefined();
  const { pending, finished } = await collectAgentBotStartupWork({ db, assertCurrent() {} }, Date.now() + 1000, new Map(), {
    reconcile: async () => {}, hasAnswer: async () => false, isShadowed: () => false,
  });
  expect([...pending.keys()]).toEqual([]);
  expect([...finished.keys()]).toEqual([]);
  const checkpointCoord = { delegationId: 'activity:closeout-1', runSequence: 1, senderSessionId: executionId };
  const checkpointClient = `${BUDDY_ACTIVITY_CHECKPOINT_PREFIX}closeout-1:1`;
  expect(await readBuddyActivityCheckpoint(db, 'lane', checkpointClient, checkpointCoord)).not.toBe('ready');
  const service = createBuddyActivityService();
  const send = vi.fn(async () => ({ ok: true as const, targetSessionId: 'lane' }));
  const publish = vi.fn(async () => {});
  const resumeDuplexCloseout = vi.fn();
  const closeoutPort = vi.fn();
  const ports = { db, assertCurrent: () => {}, notify: () => {}, pending: () => false, send, publish, resumeDuplexCloseout, closeout: closeoutPort,
    dispatch: async () => ({ ok: false as const, errorCode: 'DENIED', message: 'no' }) } as any;
  await service.recoverDelivery(ports, () => { throw new Error('unexpected recovery error'); });
  expect(send).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled(); expect(resumeDuplexCloseout).not.toHaveBeenCalled(); expect(closeoutPort).not.toHaveBeenCalled();
  await service.onTerminal({ sessionId: executionId, inputId: 'buddy-activity:continue:closeout-1:1', senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  await service.onTerminal({ sessionId: executionId, inputId: 'buddy-activity:dispatch:closeout-1', senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  expect(send).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled(); expect(resumeDuplexCloseout).not.toHaveBeenCalled(); expect(closeoutPort).not.toHaveBeenCalled();
  expect(sqlite.prepare("SELECT COUNT(*) AS n FROM messages WHERE role='assistant'").get()).toEqual({ n: 1 });
  expect(sqlite.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 3 });
  const storedCtx2 = (sqlite.prepare("SELECT context_refs_json FROM bot_delegations WHERE id='activity:closeout-1'").get() as { context_refs_json: string }).context_refs_json;
  expect(JSON.parse(storedCtx2)).toEqual(storedCtx);
  const lateReport = await service.run({ sessionId: executionId, inputId: `buddy-activity:continue:closeout-1:1` }, { action: 'report', activity_id: 'closeout-1', expected_revision: 1, phase: 'completed', progress: 'late', conclusion: 'late' }, ports);
  expect(lateReport.ok).toBe(false);
  expect(send).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled(); expect(closeoutPort).not.toHaveBeenCalled();
});

async function setupVerifiedCloseoutArchive(options: { extraUnrouted?: boolean; manualStage?: unknown } = {}) {
  const rootId = 'root-closeout';
  const executionId = 'exec-closeout';
  sqlite.prepare("INSERT INTO sessions(id,source,status,created_by_session,archived_at) VALUES (?,'desktop','active',?,NULL)")
    .run(executionId, JSON.stringify({ kind: 'session', sessionId: 'lead' }));
  sqlite.prepare(`INSERT INTO bot_delegations(id,run_sequence,child_session_id,parent_session_id,requesting_bot_id,objective,created_at,updated_at,status,completion_delivered_at,context_refs_json)
    VALUES ('activity:exec-closeout',1,?,'lead','bot','closeout archive',1,1,'completed',100,?)`)
    .run(executionId, JSON.stringify({ version: 1, phase: 'completed', duplex: { rootId }, finishedReportAt: 100 }));
  const baseMeta = { buddyParallel: { rootId, state: 'completed', surface: 'agent-duplex', routingOutcome: 'routed',
    targets: [{ rootId, state: 'completed' }] } };
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('root','lead',?,'user','{}',?,10)")
    .run(rootId, JSON.stringify(baseMeta));
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('source','lead','source','user','{}',?,20)")
    .run(JSON.stringify({ buddyParallel: { rootId, state: 'accepted', surface: 'agent-duplex', routingOutcome: 'routed',
      targets: [{ rootId, rootInputId: rootId, state: 'completed' }, { rootId, rootInputId: rootId, state: 'completed' }] } }));
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('receipt-shadow','lead','agent-bot-publication:receipt','user','{}',?,30)")
    .run(JSON.stringify({ buddyParallel: { rootId: 'agent-bot-publication:receipt', state: 'accepted', surface: 'agent-duplex',
      receipt: { messageId: 'receipt-message', rootId } } }));
  if (options.extraUnrouted) {
    sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('unrouted','lead','unrouted','user','{}',?,40)")
      .run(JSON.stringify({ buddyParallel: { rootId: 'buddy-parallel:other', state: 'accepted', surface: 'agent-duplex' } }));
  }
  const [item] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId }, { botId: 'bot', clearedAt: null }, [], () => false);
  expect(item?.inputRevision).toMatch(/:3$/);
  const closeout = { id: 'closeout-1', phase: 'completed', mode: 'agent', goalStatus: 'completed', manualStage: options.manualStage,
    updatedAt: item!.updatedAt, inputRevision: item!.inputRevision!, items: [] };
  sqlite.prepare("UPDATE messages SET agent_meta=? WHERE id='root'")
    .run(JSON.stringify({ ...baseMeta, agentBotCloseout: closeout }));
  const rootMeta = (sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root'").get() as { agent_meta: string }).agent_meta;
  const archive = (retired = false) => archiveIdleAgentBotActivity(sqlite, {
    parent: 'lead', botId: 'bot', rootId, rootInputId: rootId, rootMeta, clearedAt: null, lane: null,
    cutoff: Date.now(), finishSessions: retired ? [executionId, 'old'] : [executionId], manual: true, closeoutRevision: item!.inputRevision!,
    retiredExecutions: retired ? [{ sessionId: 'old', revision: 4, endedAt: 20 }] : [],
    completeInputIds: ['source'], executions: [],
  }, BUDDY_ARCHIVE_GUARD_SQL, EXECUTION_ID, BUDDY_ALREADY_ARCHIVED_SQL);
  return { rootId, executionId, archive };
}

it('archives a verified closeout while publication receipts are still accepted and multi-target inputs share one root', async () => {
  const { rootId, executionId, archive } = await setupVerifiedCloseoutArchive();
  const result = archive();
  expect(result).toMatchObject({ archived: true, sessions: [executionId] });
  const storedRoot = JSON.parse((sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root'").get() as { agent_meta: string }).agent_meta);
  expect(storedRoot.agentBotArchivedAt).toBeTypeOf('number');
  expect(storedRoot.agentBotCloseout).toMatchObject({ phase: 'completed', inputRevision: expect.stringMatching(/:3$/) });
  expect(sqlite.prepare("SELECT status FROM sessions WHERE id=?").get(executionId)).toEqual({ status: 'archived' });
  expect(rootId).toBe('root-closeout');
});

it('still blocks closeout archive while a genuine unrouted user input remains accepted', async () => {
  const { executionId, archive } = await setupVerifiedCloseoutArchive({ extraUnrouted: true });
  expect(archive()).toMatchObject({ archived: false, sessions: [] });
  expect(sqlite.prepare("SELECT status FROM sessions WHERE id=?").get(executionId)).toEqual({ status: 'active' });
  const storedRoot = JSON.parse((sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root'").get() as { agent_meta: string }).agent_meta);
  expect(storedRoot.agentBotArchivedAt).toBeUndefined();
});

it('projects a legacy completed execution at its delivery time and retains newer report timestamps', async () => {
  const { rootId } = await setupVerifiedCloseoutArchive();
  sqlite.exec(`UPDATE bot_delegations SET accepted_at=1, completion_delivered_at=105,
    context_refs_json=json_set(context_refs_json, '$.kind','project','$.duplex.inputIds',json('["root-closeout"]'))`);
  const service = createBuddyActivityService();
  const ports = { db, assertCurrent() {}, pending: () => false, notify: vi.fn(),
    send: async () => { throw new Error('Unexpected dispatch'); }, publish: async () => { throw new Error('Unexpected publication'); } };
  const read = async () => (await service.listDuplexProjects('lead', ports, { rootId }))[0]?.delivery?.finishedAt;
  expect(await read()).toBe(100);
  sqlite.exec("UPDATE bot_delegations SET context_refs_json=json_remove(context_refs_json,'$.finishedReportAt')");
  expect(await read()).toBe(105);
  sqlite.exec("UPDATE bot_delegations SET completion_delivered_at=NULL");
  expect(await read()).toBeUndefined();
});

it('archives a stopped, replaced attempt without claiming success and detects concurrent changes at commit', async () => {
  const { archive, rootId } = await setupVerifiedCloseoutArchive();
  sqlite.prepare("INSERT INTO sessions(id,source,status,created_by_session,user_send_at) VALUES ('old','desktop','active',?,21)")
    .run(JSON.stringify({ kind: 'session', sessionId: 'lead' }));
  sqlite.prepare(`INSERT INTO bot_delegations(id,run_sequence,child_session_id,parent_session_id,requesting_bot_id,objective,created_at,updated_at,status,context_refs_json)
    VALUES ('activity:old',4,'old','lead','bot','draft',1,1,'running',?)`)
    .run(JSON.stringify({ version: 1, phase: 'working', duplex: { rootId }, manualClosedAt: 20 }));
  expect(archive(true).archived).toBe(false);
  sqlite.exec("UPDATE sessions SET user_send_at=10 WHERE id='old'");
  expect(archive().archived).toBe(false);
  sqlite.exec("UPDATE bot_delegations SET run_sequence=5 WHERE child_session_id='old'");
  expect(archive(true).archived).toBe(false);
  sqlite.exec("UPDATE bot_delegations SET run_sequence=4 WHERE child_session_id='old'");
  expect(archive(true).archived).toBe(true);
  expect(sqlite.prepare("SELECT status FROM sessions WHERE id='old'").get()).toEqual({ status: 'archived' });
  expect(sqlite.prepare("SELECT status,completion_delivered_at FROM bot_delegations WHERE child_session_id='old'").get())
    .toEqual({ status: 'failed', completion_delivered_at: null });
});

it('revalidates task revisions and historical delivery evidence inside manual archive', async () => {
  const { rootId, archive } = await setupVerifiedCloseoutArchive({ manualStage: {
    receipts: [{ id: 'exec-closeout', revision: 1, delivery: 'result' }],
    corrections: [{ input: 'source', delivery: 'original' }],
  } });
  const publish = (id: string) => sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,'lead',?,'assistant','{}',?,50)")
    .run(id, id, JSON.stringify({ turnCompleted: true, replyToClientId: 'source', buddyParallel: { rootId, messageKind: 'delivery' } }));
  publish('result');
  expect(archive().archived).toBe(false);
  publish('original');
  sqlite.exec('UPDATE bot_delegations SET run_sequence=2');
  expect(archive().archived).toBe(false);
  sqlite.exec('UPDATE bot_delegations SET run_sequence=1');
  expect(archive().archived).toBe(true);
});
