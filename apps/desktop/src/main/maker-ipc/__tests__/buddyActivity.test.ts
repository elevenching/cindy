import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import { createBuddyActivityService, isBuddyActivityReturn, listBuddyActivities, noteBuddyActivityInteraction } from '../buddyActivity.js';
import type { BuddyActivityCommand } from '@cindy/mcps';

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key === 'bots.activity.decisionMessage' ? '[{{title}}]({{taskLink}})' : key }));

// Unit, in-memory SQLite. Existing V1 coordination tests don't dispatch modern activities.
// Reuse the real delegation schema and async DB proxy to cover persisted membership,
// duplicate/late calls, ownership after canonical replacement and one final chat result.
// A bound session with an unresolved queue receipt reproduces the early activity row.
// The same fixed request after receipt must be identified as replay, not new work.
let sqlite: Database.Database;
let db: ReturnType<typeof createDrizzleProxy>;

beforeAll(() => {
  sqlite = new Database(':memory:');
  const read = (migration: string) => readFileSync(new URL('../../../../drizzle/' + migration, import.meta.url), 'utf8');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, remote_host_id TEXT, agent_device_id TEXT, title TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, canonical_session_id TEXT, status TEXT);
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, archived_at INTEGER);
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
    DELETE FROM orca_workers; DELETE FROM orca_teams;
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
  const closeouts: string[] = [];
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
    closeout: ({ sessionId }) => { closeouts.push(sessionId); },
  };
  return { starts, input, chat, closeouts, ports, run: (sessionId: string, cmd: BuddyActivityCommand, requestId?: string,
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
  expect(await f.run('lead', a, 'input-A')).toMatchObject({
    ok: false, dispatchReceipt: 'duplicate', errorCode: 'ALREADY_DISPATCHED', activity: { sessionId: A.sessionId },
  });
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
  expect(f.closeouts).toEqual([B.sessionId, A.sessionId]);
  const addWorker = (workerId: string, leadId: string, status: 'archived' | 'active', outside = false) => {
    const [start, end] = (sqlite.prepare('SELECT accepted_at, json_extract(context_refs_json, ?) FROM bot_delegations WHERE child_session_id = ?')
      .raw().get('$.finishedReportAt', A.sessionId) as number[]);
    sqlite.prepare("INSERT INTO sessions(id,source,status,title) VALUES (?,'desktop',?,?)").run(workerId, status, workerId);
    sqlite.prepare("INSERT INTO orca_teams VALUES (?,?,'completed',?,?)").run(workerId, leadId, start!, outside ? end! + 1 : end!);
    sqlite.prepare("INSERT INTO orca_workers VALUES (?,?,?,'done',NULL,?)").run(workerId, workerId, workerId, start!);
  };
  addWorker('verified-worker', A.sessionId, 'archived');
  addWorker('active-worker', A.sessionId, 'active');
  addWorker('later-worker', A.sessionId, 'archived', true);
  addWorker('unrelated-worker', 'lead', 'archived');
  expect(await listBuddyActivities(db, 'new-lead', () => false)).toMatchObject({
    ok: true, activities: expect.arrayContaining([expect.objectContaining({ id: A.id, sessionId: A.sessionId,
      archivedWorkers: [{ sessionId: 'verified-worker', title: 'verified-worker' }] }),
      expect.objectContaining({ id: B.id, sessionId: B.sessionId })]),
  });
});

it('projects only a durable dispatch and leaves a rejection visible without a success receipt', async () => {
  const f = fixture();
  let bound!: () => void;
  const binding = new Promise<void>(resolve => { bound = resolve; });
  let accept!: () => void;
  const accepted = new Promise<void>(resolve => { accept = resolve; });
  const dispatch = f.ports.dispatch;
  f.ports.dispatch = (input, id, message, bind) => dispatch(input, id, message, async sessionId => {
    await bind(sessionId);
    bound();
    await accepted;
  });
  const input = { action: 'dispatch', key: 'dispatch', kind: 'query', title: 'Queued check', message: 'Check' } as const;
  const pending = f.run('lead', input, 'input');
  await binding;
  expect(await listBuddyActivities(db, 'lead', f.ports.pending)).toEqual({ ok: true, activities: [] });
  accept();
  const receipt = await pending;
  const activity = mustRead(receipt);
  expect(receipt).toMatchObject({ dispatchReceipt: 'accepted' });
  expect(await listBuddyActivities(db, 'lead', f.ports.pending)).toMatchObject({
    activities: [{ id: activity.id, sessionId: activity.sessionId, phase: 'working' }],
  });

  f.ports.dispatch = async () => ({ ok: false, errorCode: 'INVALID_ARGS', message: 'Invalid project' });
  const refused = await f.run('lead', { ...input, key: 'rejected', title: 'Rejected work' }, 'input');
  expect(refused).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS', activity: { phase: 'failed', sessionId: null } });
  expect(refused).not.toHaveProperty('dispatchReceipt');
  expect(await listBuddyActivities(db, 'lead', f.ports.pending)).toMatchObject({
    activities: expect.arrayContaining([expect.objectContaining({ title: 'Rejected work', phase: 'failed' })]),
  });
});

it('reconciles a lost return from the exact durable input without a second dispatch', async () => {
  const f = fixture();
  const dispatch = f.ports.dispatch;
  f.ports.dispatch = async (...args) => {
    await dispatch(...args);
    return { ok: false, errorCode: 'DELIVERY_UNCONFIRMED', message: 'Dispatch return was interrupted' };
  };
  f.ports.dispatchWasAccepted = async id => f.starts[0] === id;
  const input = { action: 'dispatch', key: 'lost-return', title: 'Recovered receipt', kind: 'query', message: 'Check' } as const;
  const receipt = await f.run('lead', input, 'owner-input');
  expect(receipt).toMatchObject({ ok: false, dispatchReceipt: 'duplicate', activity: { sessionId: f.starts[0] } });
  expect(await f.run('lead', input, 'owner-input')).toEqual(receipt);
  expect(f.starts).toHaveLength(1);
  expect(await listBuddyActivities(db, 'lead', f.ports.pending)).toMatchObject({
    activities: [{ title: input.title, sessionId: f.starts[0], phase: 'working' }],
  });
});

// Unit: the native pending notice must carry the execution device, so the
// same reminder opened from another computer cannot resolve their local ID.
it('links a follow-up decision to its execution device after the outcome was delivered', async () => {
  const f = fixture();
  const activity = mustRead(await f.run('lead', {
    action: 'dispatch', key: 'needs-input', kind: 'query', title: 'Test question', message: 'Ask',
  }, 'owner-input'));
  expect(mustRead(await f.run(activity.sessionId, {
    action: 'report', activity_id: activity.id, expected_revision: activity.revision,
    phase: 'completed', progress: 'Delivered', conclusion: 'PR follow-up is enabled',
  })).phase).toBe('completed');
  expect(f.closeouts).toEqual([activity.sessionId]);

  await noteBuddyActivityInteraction(f.ports, {
    sessionId: activity.sessionId, requestId: 'test-request', pending: () => true, deviceId: 'test-computer',
  });
  expect([...f.chat.values()]).toEqual([
    { sessionId: 'lead', message: 'PR follow-up is enabled' },
    { sessionId: 'lead', message: `[Test question](cindy://session/${activity.sessionId}?device=test-computer)` },
  ]);
});
