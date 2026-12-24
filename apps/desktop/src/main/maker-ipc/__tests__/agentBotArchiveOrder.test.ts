import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { archiveIdleAgentBotActivity } from '../../localDb/worker/opHandlers/agentBotIdleArchiveTx.js';
import { BUDDY_ALREADY_ARCHIVED_SQL, BUDDY_ARCHIVE_GUARD_SQL, EXECUTION_ID } from '../../task-management/buddyArchiveGuard.js';

let sqlite: Database.Database;
beforeAll(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, title TEXT, remote_host_id TEXT,
      agent_device_id TEXT, hidden_at INTEGER, cleared_at INTEGER, created_by_session TEXT,
      side_chat_close_pending INTEGER DEFAULT 0, orca_role TEXT, orca_remote_lead TEXT,
      active_turn_started_at INTEGER, last_turn_ended_at INTEGER, user_send_at INTEGER, pinned_at INTEGER,
      archived_at INTEGER, working_dir TEXT, worktree_path TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT, content TEXT,
      agent_meta TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, canonical_session_id TEXT, status TEXT, current_version INTEGER DEFAULT 1);
    CREATE TABLE bot_profile_versions (bot_id TEXT, version INTEGER, capabilities_json TEXT);
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, archived_at INTEGER,
      route_key TEXT, profile_version INTEGER DEFAULT 1);
    CREATE TABLE bot_delegations (id TEXT PRIMARY KEY, child_session_id TEXT, parent_session_id TEXT,
      requesting_bot_id TEXT, status TEXT, completion_delivered_at INTEGER, context_refs_json TEXT,
      run_sequence INTEGER DEFAULT 1, completed_at INTEGER, created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
    CREATE TABLE shared_task_events (session_id TEXT, kind TEXT, terminal INTEGER);
    CREATE TABLE schedules (target_session_id TEXT, status TEXT);
    CREATE TABLE session_goals (session_id TEXT, status TEXT);
    CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT);
  `);
  sqlite.exec(`
    INSERT INTO bot_profiles VALUES ('bot','lead','active',1);
    INSERT INTO bot_profile_versions VALUES ('bot',1,'{"workMode":"agent-duplex"}');
  `);
});
beforeEach(() => {
  sqlite.exec(`
    DELETE FROM messages; DELETE FROM orca_teams; DELETE FROM shared_task_events; DELETE FROM schedules;
    DELETE FROM session_goals; DELETE FROM agent_input_queue_snapshots; DELETE FROM bot_delegations;
    DELETE FROM bot_session_links; DELETE FROM sessions;
    INSERT INTO bot_session_links VALUES ('lead','bot','canonical',NULL,NULL,1);
    INSERT INTO bot_session_links VALUES ('lane','bot','thread',NULL,'route',1);
    INSERT INTO sessions(id,source,status,created_by_session,cleared_at) VALUES ('lead','bot','active',NULL,NULL);
    INSERT INTO sessions(id,source,status,created_by_session,cleared_at) VALUES ('lane','bot','active',NULL,NULL);
    INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
      VALUES ('input','lead','root','user','{}','{"buddyParallel":{"rootId":"root","state":"completed","surface":"agent-duplex"}}',50);
  `);
});
afterAll(() => sqlite.close());

function addExecution(id: string, options: { role?: string | null; activeTurn?: number; lastEnd?: number; userSendAt?: number;
  followUp?: boolean } = {}) {
  sqlite.prepare(`INSERT INTO sessions(id,source,status,title,created_by_session,cleared_at,
    active_turn_started_at,last_turn_ended_at,user_send_at,orca_role)
    VALUES (?,'desktop','active',?,?,NULL,?,?,?,?)`).run(id, 'Task ' + id,
    JSON.stringify({ kind: 'session', sessionId: 'lead' }), options.activeTurn ?? 60, options.lastEnd ?? 120,
    options.userSendAt ?? null, options.role ?? null);
  if (options.followUp) {
    sqlite.prepare(`INSERT INTO bot_delegations(id,child_session_id,parent_session_id,requesting_bot_id,status,
      completion_delivered_at,context_refs_json,run_sequence,completed_at,created_at,updated_at)
      VALUES (?,NULL,'lead','bot','completed',105,?,1,105,1,1)`).run('activity:' + id,
      JSON.stringify({ phase: 'completed', finishedReportAt: 100,
        duplex: { rootId: 'root' }, followUp: { executionSessionId: id } }));
  } else {
    sqlite.prepare(`INSERT INTO bot_delegations(id,child_session_id,parent_session_id,requesting_bot_id,status,
      completion_delivered_at,context_refs_json,run_sequence,completed_at,created_at,updated_at)
      VALUES (?,?,'lead','bot','completed',105,?,1,105,1,1)`).run('activity:' + id, id,
      JSON.stringify({ phase: 'completed', finishedReportAt: 100, duplex: { rootId: 'root' } }));
  }
}

function archive(finishSessions: string[], extra: { protectedSessions?: string[] } = {}) {
  const rootMeta = sqlite.prepare("SELECT agent_meta FROM messages WHERE id='input'").pluck().get() as string;
  return archiveIdleAgentBotActivity(sqlite, {
    parent: 'lead', botId: 'bot', rootId: 'root', rootInputId: 'root', rootMeta, clearedAt: null,
    lane: { id: 'lane', route: 'route' }, cutoff: 1000, manual: true as const, finishSessions,
    ...(extra.protectedSessions ? { protectedSessions: extra.protectedSessions } : {}), executions: [],
  }, BUDDY_ARCHIVE_GUARD_SQL, EXECUTION_ID, BUDDY_ALREADY_ARCHIVED_SQL);
}

function sessionStatus(id: string) {
  return (sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(id) as string);
}
function archivedAt() {
  return sqlite.prepare("SELECT json_extract(agent_meta, '$.agentBotArchivedAt') FROM messages WHERE id='input'").pluck().get();
}

it('archives all subordinate executions before archiving the goal', () => {
  addExecution('exec-1');
  addExecution('exec-2');
  const result = archive(['exec-1', 'exec-2', 'lane']);
  expect(result.archived).toBe(true);
  expect([...result.sessions].sort()).toEqual(['exec-1', 'exec-2', 'lane']);
  expect(sessionStatus('exec-1')).toBe('archived');
  expect(sessionStatus('exec-2')).toBe('archived');
  expect(sessionStatus('lane')).toBe('archived');
  expect(archivedAt()).toEqual(expect.any(Number));
});

it('rolls back the entire archive and keeps the goal unarchived when one execution cannot be archived', () => {
  addExecution('exec-ready');
  addExecution('exec-team', { role: 'lead' });
  const before = sqlite.prepare("SELECT context_refs_json FROM bot_delegations WHERE id='activity:exec-ready'").pluck().get();
  expect(() => archive(['exec-ready', 'exec-team', 'lane'])).toThrow(/Agent Bot archive session/);
  expect(sessionStatus('exec-ready')).toBe('active');
  expect(sessionStatus('exec-team')).toBe('active');
  expect(sessionStatus('lane')).toBe('active');
  expect(archivedAt()).toBeNull();
  expect(sqlite.prepare("SELECT context_refs_json FROM bot_delegations WHERE id='activity:exec-ready'").pluck().get()).toBe(before);
});

it('keeps the goal open while an execution turn is still running', () => {
  addExecution('exec-running', { activeTurn: 130, lastEnd: 120 });
  expect(() => archive(['exec-running', 'lane'])).toThrow(/Agent Bot archive session/);
  expect(sessionStatus('exec-running')).toBe('active');
  expect(archivedAt()).toBeNull();
});

it('archives an idle execution after an automatic continuation turn ended', () => {
  addExecution('exec-continued', { activeTurn: 106, lastEnd: 120, userSendAt: 106 });
  expect(archive(['exec-continued', 'lane'])).toMatchObject({ archived: true });
  expect(sessionStatus('exec-continued')).toBe('archived');
  expect(archivedAt()).toEqual(expect.any(Number));
});

it('does not skip protected executions passed by a caller', () => {
  addExecution('exec-protected');
  expect(() => archive(['exec-protected', 'lane'], { protectedSessions: ['exec-protected'] }))
    .toThrow('Agent Bot protected execution blocks archive.');
  expect(sessionStatus('exec-protected')).toBe('active');
  expect(sessionStatus('lane')).toBe('active');
  expect(archivedAt()).toBeNull();
});

it('includes follow-up execution sessions when enforcing goal archive order', () => {
  addExecution('exec-follow');
  expect(() => archive(['lane'])).toThrow(/Agent Bot archive session/);
  expect(sessionStatus('exec-follow')).toBe('active');
  expect(archivedAt()).toBeNull();
  addExecution('exec-main');
  expect(archive(['exec-main', 'exec-follow', 'lane'])).toMatchObject({ archived: true });
  expect(sessionStatus('exec-main')).toBe('archived');
  expect(sessionStatus('exec-follow')).toBe('archived');
});
