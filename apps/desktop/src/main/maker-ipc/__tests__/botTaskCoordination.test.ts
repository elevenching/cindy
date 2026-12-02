import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertBotTaskCoordination, readBuddyActivityCheckpoint, readBotTaskCoordination } from '../botTaskCoordination';
import { buildMakerUserMessage, sanitizeQueuedMessageForPersistence, type AgentInputQueuedMessage } from '../../../shared/agentInputQueue';
import { redactMessageOriginForSharedGuest, redactQueueItemForSharedGuest } from '../../device-link/sharedTaskMessageOrigin';
import { rebuildSessionQueueItem } from '../sessionControlService';
import { stripMainOnlySendOpts } from '../mobileClientPromptNote';
import { formatForwardedRequest } from '../forwardedRequest';

const h = vi.hoisted(() => ({ db: null as ReturnType<typeof drizzle> | null }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: h.db }) }));
let db: Database.Database;
const receipt = { delegationId: 'delegation', senderSessionId: 'child', runSequence: 2 };
beforeEach(() => {
  db = new Database(':memory:');
  h.db = drizzle(db);
  db.exec(`
    CREATE TABLE bot_delegations (id TEXT, child_session_id TEXT, requesting_bot_id TEXT, parent_session_id TEXT, run_sequence INTEGER, context_refs_json TEXT, accepted_at INTEGER, status TEXT, completion_delivered_at INTEGER);
    CREATE TABLE bot_profiles (id TEXT, canonical_session_id TEXT, status TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    CREATE TABLE sessions (id TEXT, status TEXT, source TEXT, remote_host_id TEXT, agent_device_id TEXT);
    INSERT INTO bot_delegations (id, child_session_id, requesting_bot_id, parent_session_id, run_sequence) VALUES ('delegation', 'child', 'bot', 'parent', 2);
    INSERT INTO bot_profiles VALUES ('bot', 'parent', 'active');
    INSERT INTO bot_session_links VALUES ('bot', 'parent', 'canonical', NULL);
    INSERT INTO sessions (id, status) VALUES ('child', 'active');
  `);
});
afterEach(() => db.close());

it.each([
  "UPDATE bot_delegations SET parent_session_id = 'group-lane'",
  "UPDATE bot_profiles SET canonical_session_id = 'replacement'",
  "UPDATE bot_profiles SET status = 'disabled'",
  "UPDATE bot_session_links SET role = 'history'",
  'UPDATE bot_session_links SET archived_at = 1',
  "UPDATE sessions SET status = 'archived'",
])('rejects a mismatched or retired relationship: %s', async sql => {
  db.exec(sql);
  expect(await readBotTaskCoordination('child', 'parent')).toBeNull();
  await expect(assertBotTaskCoordination('parent', receipt)).rejects.toThrow('changed');
});
it('revalidates the execution on restored queue dispatch', async () => {
  await expect(assertBotTaskCoordination('parent', JSON.parse(JSON.stringify(receipt)))).resolves.toBeUndefined();
  db.exec('UPDATE bot_delegations SET run_sequence = 3');
  await expect(assertBotTaskCoordination('parent', receipt)).rejects.toThrow('changed');
});
// A coordination message queued by a V1 delegated task before the upgrade still restores and dispatches.
it('keeps the source and body durable, but puts the coordination instruction only in model input', () => {
  const input = { message: 'File ownership agreement', persistedContent: '[UI_ACTION_TRIGGER]File ownership agreement', botTaskCoordination: receipt };
  const item = { ...input, text: input.persistedContent, agentOmitsTriggerPrefix: true,
    clientId: 'coordination', origin: { kind: 'session', senderSessionId: 'child', displayText: input.message },
    chatMessage: { clientId: 'coordination', role: 'user', content: input.persistedContent }, createOpts: {},
  } as unknown as AgentInputQueuedMessage;
  const restored = JSON.parse(JSON.stringify(sanitizeQueuedMessageForPersistence(item)));
  expect(restored.botTaskCoordination).toEqual(receipt);
  expect(restored.text).toBe('[UI_ACTION_TRIGGER]File ownership agreement');
  expect(restored.persistedContent).not.toContain('Internal task coordination');
  const wire = buildMakerUserMessage(restored);
  expect(wire).toMatchObject({ content: expect.stringContaining('Internal task coordination') });
  expect(wire).toMatchObject({ content: expect.stringContaining('File ownership agreement') });
  expect(JSON.stringify(wire)).not.toContain('[UI_ACTION_TRIGGER]');
  expect(redactQueueItemForSharedGuest(restored)).not.toHaveProperty('botTaskCoordination');
  expect(redactMessageOriginForSharedGuest({ botTaskCoordinationInput: receipt })).toEqual({});
  // New route snapshots include the owner's private provider/computer identity;
  // guests retain the existing attribution boundary on both history and pushes.
  expect(redactMessageOriginForSharedGuest({ dispatchRoute: { providerId: 'private', agentDeviceId: 'private' } })).toEqual({});
});
it('strips forged receipts from direct renderer/device-link sends', () => {
  expect(stripMainOnlySendOpts({ persistUserMessage: { clientId: 'x', content: 'Hello', botTaskCoordination: receipt } }))
    .toEqual({ persistUserMessage: { clientId: 'x', content: 'Hello' } });
});

it('retains hidden persistence and routing when the sending task edits its queued coordination', () => {
  const item = { clientId: 'edit', text: '[UI_ACTION_TRIGGER]Old agreement', persistedContent: '[UI_ACTION_TRIGGER]Old agreement',
    botTaskCoordination: receipt, agentOmitsTriggerPrefix: true, chatMessage: { role: 'user' },
    origin: { kind: 'session', senderSessionId: 'child', displayText: 'Old agreement' },
  } as unknown as AgentInputQueuedMessage;
  const edited = rebuildSessionQueueItem(item, 'Updated agreement');
  expect(edited.persistedContent).toBe('[UI_ACTION_TRIGGER]' + formatForwardedRequest({ userText: null }, 'Updated agreement'));
  expect(edited.botTaskCoordination).toEqual(receipt);
  expect(buildMakerUserMessage(edited)).toMatchObject({ content: expect.stringContaining('Updated agreement') });
});

// Unit DB fixture for the revision-15-after-revision-16 incident: the normal queue
// dispatch predicate must prove delivery for the exact activity, execution and
// recipient. A version mismatch alone cannot distinguish delivery from migration.
describe('covered buddy activity checkpoint', () => {
  const input = { delegationId: 'activity:work', senderSessionId: 'child', runSequence: 15 };
  const clientId = 'buddy-activity:checkpoint:work:15';
  const covered = (target = 'parent', client = clientId, coordination = input) =>
    readBuddyActivityCheckpoint(h.db as unknown as Parameters<typeof readBuddyActivityCheckpoint>[0],
      target, client, coordination);

  beforeEach(() => {
    const context = JSON.stringify({ version: 1, phase: 'completed',
      publication: { sessionId: 'parent', sourceRevision: 15 } });
    db.prepare(`INSERT INTO bot_delegations VALUES ('activity:work', 'child', 'bot', 'parent', 16, ?, 1, 'completed', 2)`).run(context);
    db.exec(`
      UPDATE sessions SET status = 'archived' WHERE id = 'child';
      INSERT INTO sessions (id, status, source) VALUES ('parent', 'active', 'bot');
    `);
  });

  it('settles a delivered match even after its exact execution is archived and keeps a parallel receipt live', async () => {
    db.exec(`
      INSERT INTO sessions (id, status) VALUES ('parallel-child', 'active');
      INSERT INTO bot_delegations VALUES ('activity:parallel', 'parallel-child', 'bot', 'parent', 15, '{"version":1,"phase":"reviewing"}', 1, 'waiting', NULL);
    `);
    await expect(covered()).resolves.toBe('covered');
    const parallel = { delegationId: 'activity:parallel', senderSessionId: 'parallel-child', runSequence: 15 };
    await expect(covered('parent', 'buddy-activity:checkpoint:parallel:15', parallel)).resolves.toBe('ready');
    await expect(assertBotTaskCoordination('parent', parallel)).resolves.toBeUndefined();
    await expect(covered('parent', clientId, { ...input, senderSessionId: 'parallel-child' })).resolves.toBeUndefined();
    await expect(covered('parent', 'buddy-activity:checkpoint:parallel:15')).resolves.toBeUndefined();
  });

  it('settles only the revision identified by a durable continuation accepted from the same recipient', async () => {
    db.exec(`
      UPDATE sessions SET status = 'active' WHERE id = 'child';
      UPDATE bot_delegations SET completion_delivered_at = NULL, status = 'running',
        context_refs_json = '{"version":1,"phase":"retrying","assignmentInputId":"buddy-activity:continue:work:15","assignmentSenderId":"parent"}'
        WHERE id = 'activity:work';
    `);
    await expect(covered()).resolves.toBe('covered');
    await expect(covered('parent', 'buddy-activity:checkpoint:work:14', { ...input, runSequence: 14 })).resolves.toBeUndefined();
    db.exec("UPDATE bot_delegations SET context_refs_json = json_set(context_refs_json, '$.assignmentSenderId', 'replacement') WHERE id = 'activity:work'");
    await expect(covered()).resolves.toBeUndefined();
  });

  it.each([
    "UPDATE bot_profiles SET canonical_session_id = 'replacement'",
    "UPDATE bot_session_links SET role = 'history'",
    "UPDATE sessions SET remote_host_id = 'remote' WHERE id = 'parent'",
    "UPDATE bot_delegations SET completion_delivered_at = NULL WHERE id = 'activity:work'",
    "UPDATE bot_delegations SET context_refs_json = json_set(context_refs_json, '$.publication.sessionId', 'replacement') WHERE id = 'activity:work'",
  ])('does not treat a changed or unconfirmed relationship as covered: %s', async sql => {
    db.exec(sql);
    await expect(covered()).resolves.toBeUndefined();
    await expect(assertBotTaskCoordination('parent', input)).rejects.toThrow('changed');
  });
});
