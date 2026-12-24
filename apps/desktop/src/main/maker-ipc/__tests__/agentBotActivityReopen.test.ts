import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import { isDirectGoalInput, reopenAgentBotGoalsForDirectInput, settleReportedGoalRoot } from '../agentBotActivityReopen.js';

it('reopens a goal only on user messages, never on queued assignments, continuations or automatic replay', () => {
  expect(isDirectGoalInput()).toBe(true);
  expect(isDirectGoalInput({ persistUserMessage: {} })).toBe(true);
  expect(isDirectGoalInput({ origin: { kind: 'user' } })).toBe(true);
  for (const kind of ['session', 'scheduler', 'orca']) {
    expect(isDirectGoalInput({ origin: { kind } })).toBe(false);
    expect(isDirectGoalInput({ sourceOrigin: { kind } })).toBe(false);
    expect(isDirectGoalInput({ persistUserMessage: { origin: { kind } } })).toBe(false);
    expect(isDirectGoalInput({ origin: { kind: 'user' }, persistUserMessage: { origin: { kind } } })).toBe(false);
  }
  expect(isDirectGoalInput({ persistUserMessage: { autoResume: true } })).toBe(false);
  expect(isDirectGoalInput({ persistUserMessage: { automaticReplaySourceClientId: 'first' } })).toBe(false);
  expect(isDirectGoalInput({ persistUserMessage: { sourcePlugin: {} } })).toBe(false);
});

let sqlite: Database.Database;
let db: ReturnType<typeof createDrizzleProxy>;
let client: DbClient;

beforeAll(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, title TEXT, cleared_at INTEGER,
      created_by_session TEXT, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, archived_at INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT, content TEXT,
      agent_meta TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
    CREATE TABLE bot_delegations (id TEXT PRIMARY KEY, child_session_id TEXT, parent_session_id TEXT,
      requesting_bot_id TEXT, status TEXT, run_sequence INTEGER, completion_delivered_at INTEGER,
      completed_at INTEGER, created_at INTEGER, updated_at INTEGER, context_refs_json TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, canonical_session_id TEXT, status TEXT, current_version INTEGER);
    CREATE TABLE bot_profile_versions (bot_id TEXT, version INTEGER, capabilities_json TEXT);
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, archived_at INTEGER,
      route_key TEXT, profile_version INTEGER DEFAULT 1);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
    CREATE TABLE shared_task_events (session_id TEXT, kind TEXT, terminal INTEGER);
    CREATE TABLE schedules (target_session_id TEXT, status TEXT);
    CREATE TABLE session_goals (session_id TEXT, status TEXT);
    CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT);
  `);
  const transport = {
    send: async (op: string, input: { sql: string; params: unknown[] }) => {
      const stmt = sqlite.prepare(input.sql);
      if (op === 'rawAll') return stmt.raw().all(...input.params);
      if (op === 'rawGet') return stmt.raw().get(...input.params);
      if (op === 'run') return stmt.run(...input.params);
      throw new Error('Unexpected DB operation: ' + op);
    },
  } as DbTransport;
  db = createDrizzleProxy(transport);
  client = {
    query: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...params) as unknown[],
    drizzle: db,
    drizzleWithPreSend: () => db,
  } as unknown as DbClient;
});
beforeEach(() => {
  sqlite.exec(`
    DELETE FROM messages; DELETE FROM bot_delegations; DELETE FROM sessions;
    DELETE FROM orca_teams; DELETE FROM shared_task_events; DELETE FROM schedules;
    DELETE FROM session_goals; DELETE FROM agent_input_queue_snapshots;
    INSERT INTO sessions(id,source,status,title,cleared_at,active_turn_started_at,last_turn_ended_at)
      VALUES ('lead','bot','active','Workspace',NULL,1,2);
    INSERT INTO sessions(id,source,status,title,cleared_at,active_turn_started_at,last_turn_ended_at)
      VALUES ('exec-1','desktop','active','Task',NULL,60,120);
  `);
});

function seedRoot(options: { archivedAt?: number } = {}) {
  const meta = {
    buddyParallel: {
      rootId: 'root', rootInputId: 'root', state: 'completed', surface: 'agent-duplex',
      targets: [{ rootId: 'root', rootInputId: 'root', state: 'completed', afterDelivery: 'closeout_and_archive' }],
    },
    agentBotCloseout: { id: 'closeout-1', phase: 'completed', goalStatus: 'completed', updatedAt: 50, inputRevision: '3:1', items: [] },
    agentBotLifecycle: { version: 1, rootId: 'root', goal: 'archive', phase: 'failed', requestId: 'r1', trigger: 'main',
      cleanup: true, requestedAt: 50, updatedAt: 51, attempts: 1, error: 'task_blocked',
      blockers: [{ sessionId: 'exec-1', title: 'Task', code: 'busy' }] },
    agentBotGoalLoop: {
      version: 1, rootId: 'root', sourceInputId: 'root', requirement: 'closeout_and_archive', permissionMode: 'ask',
      state: 'satisfied', progress: { phase: 'satisfied', attempts: 1, closeoutAttempts: 1, retryAttempts: 0, updatedAt: 50 },
      events: [], createdAt: 1, updatedAt: 50,
    },
    ...(options.archivedAt ? { agentBotArchivedAt: options.archivedAt } : {}),
  };
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES ('root-row','lead','root','user','{}',?,10)`).run(JSON.stringify(meta));
  sqlite.prepare(`INSERT INTO bot_delegations(id,child_session_id,parent_session_id,requesting_bot_id,status,
    run_sequence,completion_delivered_at,completed_at,created_at,updated_at,context_refs_json)
    VALUES ('activity:exec-1','exec-1','lead','bot','completed',2,105,105,1,1,?)`).run(JSON.stringify({
    version: 1, phase: 'completed', finishedReportAt: 100, reportHash: 'h', conclusion: 'done',
    duplex: { rootId: 'root', inputIds: ['root'], direct: true },
  }));
}

const owner = () => ({ db, client, assertCurrent: () => undefined });

it('returns a goal with a completed task to in-progress when the user adds work in the task', async () => {
  seedRoot();
  expect(await reopenAgentBotGoalsForDirectInput(owner(), 'exec-1')).toEqual([{ parent: 'lead', rootId: 'root' }]);
  const delegation = sqlite.prepare(`SELECT status, run_sequence, completion_delivered_at, context_refs_json FROM bot_delegations WHERE id='activity:exec-1'`)
    .get() as { status: string; run_sequence: number; completion_delivered_at: number | null; context_refs_json: string };
  expect(delegation).toMatchObject({ status: 'running', run_sequence: 3, completion_delivered_at: null });
  const context = JSON.parse(delegation.context_refs_json);
  expect(context).toMatchObject({ phase: 'working' });
  expect(context.reportHash).toBeUndefined();
  expect(context.conclusion).toBeUndefined();
  const meta = JSON.parse((sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'").pluck().get() as string));
  expect(meta.buddyParallel.targets[0].state).toBe('running');
  expect(meta.agentBotCloseout).toBeUndefined();
  expect(meta.agentBotLifecycle).toBeUndefined();
  expect(meta.agentBotGoalLoop).toMatchObject({ state: 'waiting_delivery', progress: { phase: 'awaiting_delivery' } });
  expect(meta.agentBotGoalLoop.progress.blockers).toBeUndefined();
});

it('reopens an archived goal when the user adds work in its task, and does not reopen an active goal twice', async () => {
  seedRoot();
  expect(await reopenAgentBotGoalsForDirectInput(owner(), 'exec-1')).toHaveLength(1);
  expect(await reopenAgentBotGoalsForDirectInput(owner(), 'exec-1')).toEqual([]);
  sqlite.exec("DELETE FROM messages; DELETE FROM bot_delegations;");
  seedRoot({ archivedAt: 500 });
  expect(await reopenAgentBotGoalsForDirectInput(owner(), 'exec-1')).toEqual([{ parent: 'lead', rootId: 'root' }]);
  const meta = JSON.parse((sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'").pluck().get() as string));
  expect(meta.buddyParallel.targets[0].state).toBe('running');
  expect(meta.agentBotArchivedAt).toBeUndefined();
});

it('removes a previous archive seal only when a new direct input reopens the execution', async () => {
  seedRoot();
  sqlite.prepare("UPDATE bot_delegations SET context_refs_json=json_set(context_refs_json,'$.manualClosedAt',123)").run();
  await reopenAgentBotGoalsForDirectInput(owner(), 'exec-1');
  expect(sqlite.prepare("SELECT json_extract(context_refs_json,'$.manualClosedAt') AS closed FROM bot_delegations").get())
    .toEqual({ closed: null });
});

it('settles a reopened older input only with its own prior receipt and a newer request', async () => {
  seedRoot();
  await reopenAgentBotGoalsForDirectInput(owner(), 'exec-1');
  const settle = () => settleReportedGoalRoot(owner(), 'lead', 'root', 'new');
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES ('new','lead','new','user','{}',200)").run();
  expect(await settle()).toBe(false);
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('r','lead','buddy-activity:result:exec-1','assistant','done',?,100)")
    .run(JSON.stringify({ turnCompleted: true, buddyParallel: { rootId: 'root', inputIds: ['root'] } }));
  expect(await settle()).toBe(true);
  expect(await settle()).toBe(false);
});
