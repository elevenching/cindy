import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import { createBuddyActivityService, isBuddyActivityReturn, listBuddyActivities } from '../buddyActivity.js';
import type { BuddyActivityCommand } from '@cindy/mcps';

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));

// Unit, in-memory SQLite. Existing V1 coordination tests don't dispatch modern activities.
// Reuse the real delegation schema and async DB proxy to cover persisted membership,
// duplicate/late calls, ownership after canonical replacement and one final chat result.
let sqlite: Database.Database;
let db: ReturnType<typeof createDrizzleProxy>;

beforeAll(() => {
  sqlite = new Database(':memory:');
  const read = (migration: string) => readFileSync(new URL('../../../../drizzle/' + migration, import.meta.url), 'utf8');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, remote_host_id TEXT, agent_device_id TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, canonical_session_id TEXT, status TEXT);
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, archived_at INTEGER);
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
    DELETE FROM bot_delegations; DELETE FROM bot_session_links; DELETE FROM bot_profiles; DELETE FROM sessions;
    INSERT INTO sessions(id,source,status) VALUES ('lead','bot','active'), ('other','bot','active'),
      ('new-lead','bot','active'), ('group','bot','active');
    INSERT INTO bot_profiles VALUES ('bot','lead','active'), ('other-bot','other','active');
    INSERT INTO bot_session_links VALUES ('lead','bot','canonical',NULL), ('other','other-bot','canonical',NULL),
      ('new-lead','bot','history',0), ('group','bot','group',NULL);
  `);
});
afterAll(() => sqlite.close());

function fixture() {
  const service = createBuddyActivityService();
  const starts: string[] = [];
  const input = new Map<string, { sessionId: string; coordination?: { delegationId: string; senderSessionId: string; runSequence: number } }>();
  const chat = new Map<string, { sessionId: string; message: string }>();
  const ports: Parameters<typeof service.run>[2] = {
    db, assertCurrent: () => undefined, notify: () => undefined, pending: () => false,
    dispatch: async (_request, sessionId, _message, bind) => {
      starts.push(sessionId);
      sqlite.prepare("INSERT INTO sessions(id,source,status) VALUES (?,'ordinary','active')").run(sessionId);
      await bind(sessionId);
      return { ok: true, targetSessionId: sessionId };
    },
    send: async ({ clientId, sessionId, coordination }) => {
      input.set(clientId, { sessionId, coordination });
      return { ok: true, targetSessionId: sessionId };
    },
    publish: async (sessionId, clientId, message) => {
      expect(chat.has(clientId)).toBe(false);
      chat.set(clientId, { sessionId, message });
    },
  };
  return { starts, input, chat, run: (sessionId: string, cmd: BuddyActivityCommand, requestId?: string,
    coordination?: Parameters<typeof service.run>[0]['coordination']) => service.run({ sessionId, requestId, coordination }, cmd, ports) };
}

function mustRead(response: { ok: boolean; activity?: unknown }) {
  expect(response.ok).toBe(true);
  return response.activity as { id: string; sessionId: string; phase: string; revision: number; progress: string; evidence?: string };
}

it('compares exact revisions, keeps A and B distinct and only delivers their authorized results', async () => {
  const f = fixture();
  const a = { action: 'dispatch', key: 'one', kind: 'project', title: 'A', message: 'Run the check' } as const;
  const b = { ...a, kind: 'query', title: 'B' } as const;
  expect(await f.run('group', a, 'input-A')).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
  const A = mustRead(await f.run('lead', a, 'input-A'));
  expect(mustRead(await f.run('lead', a, 'input-A')).sessionId).toBe(A.sessionId);
  const B = mustRead(await f.run('lead', b, 'input-B'));
  expect(f.starts).toEqual([A.sessionId, B.sessionId]);
  const first = { action: 'report', activity_id: A.id, expected_revision: A.revision, phase: 'verifying', progress: 'Check running' } as const;
  expect(await f.run(B.sessionId, first)).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
  const verifying = mustRead(await f.run(A.sessionId, first));
  expect(f.input.size).toBe(0);
  expect(f.chat.size).toBe(0);

  const answer = { action: 'report', activity_id: B.id, expected_revision: B.revision, phase: 'completed',
    progress: 'Answered', conclusion: 'B answer' } as const;
  expect(mustRead(await f.run(B.sessionId, answer)).phase).toBe('completed');
  expect(mustRead(await f.run(B.sessionId, answer)).phase).toBe('completed');
  expect([...f.chat.values()]).toEqual([{ sessionId: 'lead', message: 'B answer' }]);
  expect(await f.run(A.sessionId, { ...first, progress: 'Old check' })).toMatchObject({ errorCode: 'STALE_ACTIVITY' });

  const failed = mustRead(await f.run(A.sessionId, { ...first, expected_revision: verifying.revision, phase: 'failed',
    progress: 'Check exited 1', evidence: 'Observed actual failing check' }));
  expect(failed.phase).toBe('failed');
  const [failureCheckpoint] = f.input.values();
  expect(failureCheckpoint.sessionId).toBe('lead');
  const continuation = { action: 'continue', activity_id: A.id, expected_revision: failed.revision, message: 'Fix and rerun' } as const;
  expect(await f.run('other', continuation, 'own-request')).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
  const retrying = mustRead(await f.run('lead', continuation, undefined, failureCheckpoint.coordination));
  expect(retrying.phase).toBe('retrying');
  expect([...f.input.values()].at(-1)?.sessionId).toBe(A.sessionId);

  const checking = mustRead(await f.run(A.sessionId, { ...first, expected_revision: retrying.revision }));
  sqlite.exec(`
    UPDATE bot_profiles SET canonical_session_id='new-lead' WHERE id='bot';
    UPDATE bot_session_links SET role='history', archived_at=1 WHERE session_id='lead';
    UPDATE bot_session_links SET role='canonical', archived_at=NULL WHERE session_id='new-lead';
  `);
  expect(await isBuddyActivityReturn(db, A.sessionId, 'lead')).toBe(true);
  expect(await isBuddyActivityReturn(db, A.sessionId, 'new-lead')).toBe(true);
  expect(await isBuddyActivityReturn(db, A.sessionId, 'other')).toBe(false);
  const result = mustRead(await f.run(A.sessionId, { ...first, expected_revision: checking.revision, phase: 'completed',
    progress: 'Check passed', conclusion: 'A candidate', evidence: 'Check exited 0' }));
  expect(result.phase).toBe('reviewing');
  expect(f.chat.size).toBe(1);
  const reviewCheckpoint = [...f.input.values()].at(-1)!;
  expect(reviewCheckpoint.sessionId).toBe('new-lead');
  const publish = { action: 'publish', activity_id: A.id, expected_revision: result.revision, conclusion: 'A verified' } as const;
  expect(mustRead(await f.run('new-lead', publish, undefined, reviewCheckpoint.coordination)).phase).toBe('completed');
  expect(mustRead(await f.run('new-lead', publish, undefined, reviewCheckpoint.coordination)).phase).toBe('completed');
  expect([...f.chat.values()]).toContainEqual({ sessionId: 'new-lead', message: 'A verified' });
  expect(f.chat.size).toBe(2);
  expect(await listBuddyActivities(db, 'new-lead', () => false)).toMatchObject({
    ok: true, activities: expect.arrayContaining([expect.objectContaining({ id: A.id, sessionId: A.sessionId }),
      expect.objectContaining({ id: B.id, sessionId: B.sessionId })]),
  });
});
