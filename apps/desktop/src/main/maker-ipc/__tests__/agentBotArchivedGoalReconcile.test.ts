import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import { archiveIdleAgentBotActivity } from '../../localDb/worker/opHandlers/agentBotIdleArchiveTx.js';
import { BUDDY_ALREADY_ARCHIVED_SQL, BUDDY_ARCHIVE_GUARD_SQL, EXECUTION_ID } from '../../task-management/buddyArchiveGuard.js';
import {
  listArchivedGoalsWithActiveExecutions, reconcileArchivedGoalLeftovers, restoreArchivedAgentBotGoal,
  type ArchivedGoalLeftoverReconcileDeps,
} from '../agentBotArchivedGoalReconcile.js';

let sqlite: Database.Database;
let db: ReturnType<typeof createDrizzleProxy>;
let client: DbClient;

beforeAll(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, title TEXT, cleared_at INTEGER,
      created_by_session TEXT, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, archived_at INTEGER,
      remote_host_id TEXT, agent_device_id TEXT, hidden_at INTEGER, worktree_path TEXT, pinned_at INTEGER,
      user_send_at INTEGER, snoozed_until INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT, content TEXT,
      agent_meta TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
    CREATE TABLE bot_delegations (id TEXT PRIMARY KEY, child_session_id TEXT, parent_session_id TEXT,
      requesting_bot_id TEXT, status TEXT, completion_delivered_at INTEGER, context_refs_json TEXT,
      run_sequence INTEGER DEFAULT 1, completed_at INTEGER, created_at INTEGER DEFAULT 1, updated_at INTEGER DEFAULT 1);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, canonical_session_id TEXT, status TEXT, current_version INTEGER DEFAULT 1);
    CREATE TABLE bot_profile_versions (bot_id TEXT, version INTEGER, capabilities_json TEXT);
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, archived_at INTEGER,
      route_key TEXT, profile_version INTEGER DEFAULT 1);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT, created_at INTEGER, completed_at INTEGER);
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
    tx: async (name: string, args: unknown) => {
      if (name !== 'agentBot.archiveIdle') throw new Error('Unexpected transaction: ' + name);
      return archiveIdleAgentBotActivity(sqlite, args as Parameters<typeof archiveIdleAgentBotActivity>[1],
        BUDDY_ARCHIVE_GUARD_SQL, EXECUTION_ID, BUDDY_ALREADY_ARCHIVED_SQL) as never;
    },
  } as unknown as DbClient;
});
beforeEach(() => {
  sqlite.exec(`
    DELETE FROM messages; DELETE FROM bot_delegations; DELETE FROM bot_session_links; DELETE FROM sessions;
    DELETE FROM bot_profiles; DELETE FROM bot_profile_versions; DELETE FROM orca_teams;
    DELETE FROM shared_task_events; DELETE FROM schedules; DELETE FROM session_goals;
    DELETE FROM agent_input_queue_snapshots;
    INSERT INTO sessions(id,source,status,title,cleared_at) VALUES ('lead','bot','active','Workspace',NULL);
    INSERT INTO bot_profiles VALUES ('bot','lead','active',1);
    INSERT INTO bot_profile_versions VALUES ('bot',1,'{"workMode":"agent-duplex"}');
    INSERT INTO bot_session_links VALUES ('lead','bot','canonical',NULL,NULL,1);
  `);
});
afterAll(() => sqlite.close());

function seedArchivedGoal(options: { archivedAt?: number | null; execStatus?: string; extraArchivedSession?: boolean } = {}) {
  const meta = {
    buddyParallel: {
      rootId: 'root', rootInputId: 'root', state: 'completed', surface: 'agent-duplex',
      targets: [{ rootId: 'root', rootInputId: 'root', state: 'completed' }],
    },
    agentBotCloseout: { id: 'closeout-1', phase: 'completed', goalStatus: 'completed', updatedAt: 50, inputRevision: '1:1', items: [] },
    agentBotLifecycle: { version: 1, rootId: 'root', goal: 'archive', phase: 'archived', requestId: 'r1', trigger: 'main',
      cleanup: true, requestedAt: 50, updatedAt: 51, attempts: 1 },
    ...(options.archivedAt === null ? {} : { agentBotArchivedAt: options.archivedAt ?? 500 }),
  };
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES ('root-row','lead','root','user','{}',?,10)`).run(JSON.stringify(meta));
  sqlite.prepare(`INSERT INTO sessions(id,source,status,title,created_by_session,active_turn_started_at,last_turn_ended_at)
    VALUES ('exec-1','desktop',?,'Leftover Task',?,60,120)`)
    .run(options.execStatus ?? 'active', JSON.stringify({ kind: 'session', sessionId: 'lead' }));
  sqlite.prepare(`INSERT INTO bot_delegations(id,child_session_id,parent_session_id,requesting_bot_id,status,
    completion_delivered_at,context_refs_json,run_sequence,completed_at,created_at,updated_at)
    VALUES ('activity:exec-1','exec-1','lead','bot','completed',105,?,1,105,1,1)`).run(JSON.stringify({
    version: 1, phase: 'completed', finishedReportAt: 100, duplex: { rootId: 'root' },
  }));
  if (options.extraArchivedSession) {
    sqlite.prepare(`INSERT INTO sessions(id,source,status,title,created_by_session,active_turn_started_at,last_turn_ended_at,archived_at)
      VALUES ('exec-old','desktop','archived','Old Task',?,60,120,500)`).run(JSON.stringify({ kind: 'session', sessionId: 'lead' }));
    sqlite.prepare(`INSERT INTO bot_delegations(id,child_session_id,parent_session_id,requesting_bot_id,status,
      completion_delivered_at,context_refs_json,run_sequence,completed_at,created_at,updated_at)
      VALUES ('activity:exec-old','exec-old','lead','bot','completed',105,?,1,105,1,1)`).run(JSON.stringify({
      version: 1, phase: 'completed', finishedReportAt: 100, duplex: { rootId: 'root' },
    }));
  }
}

const owner = () => ({ db, client, assertCurrent: () => undefined });

function deps(overrides: Partial<ArchivedGoalLeftoverReconcileDeps> = {}) {
  const events: string[] = [];
  const base: ArchivedGoalLeftoverReconcileDeps = {
    assertCurrent: () => undefined,
    assess: async () => ({ state: 'archivable' }),
    archiveSessions: async () => ({ ok: true, archived: ['exec-1'] }),
    restoreGoal: async () => true,
    afterRestore: async () => { events.push('afterRestore'); },
    afterArchive: async () => { events.push('afterArchive'); },
  };
  const merged: ArchivedGoalLeftoverReconcileDeps = {
    ...base,
    ...overrides,
    assess: overrides.assess ?? (async () => { events.push('assess'); return { state: 'archivable' }; }),
    archiveSessions: overrides.archiveSessions ?? (async () => { events.push('archive'); return { ok: true, archived: ['exec-1'] }; }),
    restoreGoal: overrides.restoreGoal ?? (async () => { events.push('restore'); return true; }),
    afterRestore: overrides.afterRestore ?? (async () => { events.push('afterRestore'); }),
    afterArchive: overrides.afterArchive ?? (async () => { events.push('afterArchive'); }),
  };
  return { merged, events };
}

it('lists archived goals that still have active execution sessions', async () => {
  seedArchivedGoal();
  const entries = await listArchivedGoalsWithActiveExecutions(owner());
  expect(entries).toEqual([{
    parent: 'lead', botId: 'bot', rootId: 'root', archivedAt: 500,
    sessions: [{ sessionId: 'exec-1', title: 'Leftover Task', finishedReportAt: 100 }],
  }]);
  sqlite.exec("UPDATE messages SET agent_meta = json_remove(agent_meta, '$.agentBotArchivedAt')");
  expect(await listArchivedGoalsWithActiveExecutions(owner())).toEqual([]);
});

it('archives leftover sessions without restoring an archived goal when every leftover is archivable', async () => {
  seedArchivedGoal();
  const { merged, events } = deps();
  const results = await reconcileArchivedGoalLeftovers(owner(), merged);
  expect(results).toEqual([{
    parent: 'lead', botId: 'bot', rootId: 'root', action: 'archived_leftovers', archived: ['exec-1'], blockers: [],
  }]);
  expect(events).toEqual(['assess', 'archive', 'afterArchive']);
});

it('restores the archived goal instead of archiving when a leftover has a blocker', async () => {
  seedArchivedGoal();
  const restoredBlockers: unknown[] = [];
  const { merged, events } = deps({
    assess: async () => ({ state: 'blocked', code: 'team', detail: 'active_team' }),
    afterRestore: async (_entry, blockers) => { restoredBlockers.push(blockers); },
  });
  const results = await reconcileArchivedGoalLeftovers(owner(), merged);
  expect(results).toEqual([{
    parent: 'lead', botId: 'bot', rootId: 'root', action: 'restored_goal', archived: [],
    blockers: [{ sessionId: 'exec-1', title: 'Leftover Task', code: 'team', detail: 'active_team' }],
  }]);
  expect(events).toEqual(['restore']);
  expect(restoredBlockers).toEqual([[{ sessionId: 'exec-1', title: 'Leftover Task', code: 'team', detail: 'active_team' }]]);
});

it('restores the goal when archiving leftover sessions fails so no archived goal keeps active tasks', async () => {
  seedArchivedGoal();
  const { merged, events } = deps({
    archiveSessions: async () => ({ ok: false, archived: [], failedSessionId: 'exec-1', detail: 'busy' }),
  });
  const results = await reconcileArchivedGoalLeftovers(owner(), merged);
  expect(results).toEqual([{
    parent: 'lead', botId: 'bot', rootId: 'root', action: 'failed_restored', archived: [],
    blockers: [{ sessionId: 'exec-1', code: 'unverified', detail: 'busy' }],
  }]);
  expect(events).toEqual(['assess', 'restore', 'afterRestore']);
});

it('restores an archived goal and its same-batch sessions while keeping the active leftover task', async () => {
  seedArchivedGoal({ extraArchivedSession: true });
  const result = await restoreArchivedAgentBotGoal(owner(), {
    parent: 'lead', botId: 'bot', rootId: 'root', archivedAt: 500,
    sessions: [{ sessionId: 'exec-1', title: 'Leftover Task', finishedReportAt: 100 }],
  });
  expect(result).toEqual({ restored: true, sessions: ['exec-old'] });
  expect(sqlite.prepare("SELECT status FROM sessions WHERE id='exec-1'").pluck().get()).toBe('active');
  expect(sqlite.prepare("SELECT status FROM sessions WHERE id='exec-old'").pluck().get()).toBe('active');
  const meta = JSON.parse(sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'").pluck().get() as string);
  expect(meta.agentBotArchivedAt).toBeUndefined();
  expect(meta.agentBotCloseout).toBeUndefined();
  expect(meta.agentBotLifecycle).toBeUndefined();
  expect(meta.agentBotRestoredAt).toBeTypeOf('number');
});
