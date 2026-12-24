import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { AgentEvent, Maker, Session, SessionSendResult } from '@cindy/maker-core';
import type { FireContext, Logger, Notifier, Schedule } from '@cindy/maker-scheduler';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig, type AnySQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  dir: '',
  ownerScope: 'owner-1',
  boundaryPending: false,
  profile: {
    botId: 'cindy-default',
    state: 'active' as const,
  } as { botId: string; state: 'active' | 'retired' } | null,
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.ownerScope,
  isAppSessionBoundaryPending: () => state.boundaryPending,
  ownerScopedUserDataPath: (part?: string) => (part ? path.join(state.dir, part) : state.dir),
}));

vi.mock('../ownTeammateProject.js', () => ({
  readOwnTeammateProject: async (dir: string | undefined) => {
    if (!dir) return null;
    if (dir.endsWith('/bots/cindy-default/workspace')) return state.profile;
    return null;
  },
}));

vi.mock('../../localDb/ipc/sessions.js', () => ({
  broadcastSessionPatched: vi.fn(),
  touchUserSendInDb: vi.fn(async () => undefined),
  getSessionRowSnapshot: vi.fn(async () => null),
  getSessionFsSnapshot: vi.fn(async () => null),
  restoreArchivedSessionForSend: vi.fn(async () => undefined),
}));

import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { sessionCreateToRow } from '../../localDb/mapper.js';
import * as schema from '../../localDb/schema.js';
import { readBotResponsibilityScope, readTaskResponsibilities, setTaskResponsibility } from '../../maker-ipc/botTaskResponsibility.js';
import { parseSessionCreatedBy } from '../../../shared/sessionOrigin.js';
import {
  __resetScheduledBotOwnerStoreCacheForTests,
  deleteScheduledBotOwner,
  listScheduledBotOwners,
  readScheduledBotOwner,
  writeScheduledBotOwner,
} from '../botOwnerStore.js';
import {
  reconcileAllBotScheduledSessions,
  reconcileBotScheduledSessionsForSchedule,
  recordBotScheduledSessionResponsibility,
  resolveBotProfileForScheduleOwner,
  resolveCallerBotOwnerForSchedule,
  resolveScheduledBotOwner,
} from '../botOwner.js';
import { FeishuScheduleStorage } from '../feishuScheduleStorage.js';
import { MakerScheduleRunner } from '../runner.js';

const {
  botDelegations,
  botProfiles,
  botSessionLinks,
  messages,
  scheduleRuns,
  schedules,
  scheduleSessionLatestRuns,
  sessions,
} = schema;

function createSqliteTableFromDrizzle(db: Database.Database, table: AnySQLiteTable): void {
  const config = getTableConfig(table);
  const cols = config.columns.map((col) => {
    const parts = [`"${col.name}"`, col.getSQLType()];
    if (col.primary) parts.push('PRIMARY KEY');
    return parts.join(' ');
  });
  db.exec(`CREATE TABLE "${config.name}" (${cols.join(', ')})`);
}

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  const now = Date.UTC(2026, 11, 10, 8, 0, 0);
  return {
    id: '875940fe-3029-4053-a5c0-c3dbf3a6ac37',
    scheduleRevision: 1,
    name: '每天同步 Cindy 官方更新',
    prompt: 'Sync upstream',
    jobType: 'prompt',
    source: 'user',
    executionMode: 'agent',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'claude-code',
    model: 'claude-sonnet-4-6',
    workspaceKind: 'project',
    workingDir: '/Users/dev/workspaces/cindy',
    useWorktree: false,
    persistentSession: false,
    silentWhenIdle: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe('scheduled bot ownership store, resolver, reconciler, and runner integration', () => {
  let sqlite: Database.Database | null = null;
  let drizzleDb: ReturnType<typeof drizzle<typeof schema>>;

  beforeEach(async () => {
    state.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-schedule-owner-'));
    state.ownerScope = 'owner-1';
    state.boundaryPending = false;
    state.profile = { botId: 'cindy-default', state: 'active' };
    __resetScheduledBotOwnerStoreCacheForTests();

    sqlite = new Database(':memory:');
    for (const table of [
      sessions,
      messages,
      schedules,
      scheduleRuns,
      scheduleSessionLatestRuns,
      botProfiles,
      botSessionLinks,
      botDelegations,
    ]) {
      createSqliteTableFromDrizzle(sqlite, table);
    }
    drizzleDb = drizzle(sqlite, { schema });
    setCurrentDbClient(
      createDbClientForHandle({
        db: sqlite,
        drizzle: drizzleDb,
      }),
      'owner-1',
    );
  });

  afterEach(async () => {
    __resetScheduledBotOwnerStoreCacheForTests();
    clearCurrentDbClient();
    sqlite?.close();
    sqlite = null;
    await fs.rm(state.dir, { recursive: true, force: true });
  });

  async function seedBot(
    id = 'cindy-default',
    displayName = 'Cindy',
    status: 'active' | 'deleting' = 'active',
    hiddenAt: number | null = null,
  ) {
    const now = Date.UTC(2026, 11, 10, 7, 0, 0);
    const canonicalId = `${id}-canonical`;
    await drizzleDb
      .insert(sessions)
      .values(
        sessionCreateToRow(
          canonicalId,
          {
            title: displayName,
            source: 'bot',
            agentKind: 'cc',
            model: 'claude-sonnet-4-6',
            providerId: 'anthropic',
            effort: 'medium',
            fastMode: false,
            permissionMode: 'auto',
            workspaceKind: 'dialogue',
            workingDir: `/bots/${id}`,
          },
          now,
        ),
      )
      .run();
    await drizzleDb
      .insert(botProfiles)
      .values({
        id,
        displayName,
        description: '',
        avatar: '🤖',
        avatarColor: 'violet',
        status,
        hiddenAt,
        currentVersion: 1,
        canonicalSessionId: canonicalId,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    await drizzleDb
      .insert(botSessionLinks)
      .values({
        id: `link-${id}-canonical`,
        botId: id,
        sessionId: canonicalId,
        profileVersion: 1,
        role: 'canonical',
        createdAt: now,
      })
      .run();
    return canonicalId;
  }

  async function seedSession(id: string, overrides: Partial<typeof sessions.$inferInsert> = {}) {
    const now = Date.UTC(2026, 11, 10, 8, 30, 0);
    const base = sessionCreateToRow(
      id,
      {
        title: 'Task',
        agentKind: 'cc',
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
        permissionMode: 'bypassPermissions',
        workspaceKind: 'project',
        projectDir: '/Users/dev/workspaces/cindy',
        workingDir: '/Users/dev/workspaces/cindy',
      },
      now,
    );
    await drizzleDb
      .insert(sessions)
      .values({
        ...base,
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        ...overrides,
      })
      .run();
  }

  it('persists, caches, isolates, and deletes scheduled bot owner records safely', async () => {
    await writeScheduledBotOwner('sch-1', { botId: 'cindy-default', sourceSessionId: '4520-cindy' });
    expect(readScheduledBotOwner('sch-1')).toMatchObject({
      scheduleId: 'sch-1',
      botId: 'cindy-default',
      sourceSessionId: '4520-cindy',
    });
    expect(listScheduledBotOwners()).toHaveLength(1);

    state.ownerScope = 'owner-2';
    state.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-schedule-owner-2-'));
    try {
      expect(readScheduledBotOwner('sch-1')).toBeNull();
      expect(listScheduledBotOwners()).toEqual([]);

      await fs.writeFile(path.join(state.dir, 'scheduled-bot-owners.json'), '{not-valid-json', 'utf8');
      expect(readScheduledBotOwner('sch-1')).toBeNull();
      expect(listScheduledBotOwners()).toEqual([]);
      expect(await fs.readFile(path.join(state.dir, 'scheduled-bot-owners.json'), 'utf8')).toBe('{not-valid-json');
    } finally {
      await fs.rm(state.dir, { recursive: true, force: true });
    }

    state.ownerScope = 'owner-1';
    state.dir = path.dirname(state.dir);
    const originalTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-schedule-owner-restore-'));
    state.dir = originalTemp;
    __resetScheduledBotOwnerStoreCacheForTests();
    await writeScheduledBotOwner('sch-1', { botId: 'cindy-default' });
    await deleteScheduledBotOwner('sch-1');
    expect(readScheduledBotOwner('sch-1')).toBeNull();
    expect(listScheduledBotOwners()).toEqual([]);
  });

  it('resolves caller bot owner across canonical, thread, bot-dispatched, and delegation sessions while skipping group-assistant and ordinary callers', async () => {
    const canonicalId = await seedBot('cindy-default', 'Cindy');
    const otherCanonical = await seedBot('helper-2', 'Helper');
    await seedBot('deleting-bot', 'Deleting', 'deleting');
    const hiddenCanonical = await seedBot('hidden-bot', 'Hidden', 'active', 123456);

    await seedSession('thread-1', { source: 'bot' });
    await drizzleDb
      .insert(botSessionLinks)
      .values({
        id: 'link-thread-1',
        botId: 'cindy-default',
        sessionId: 'thread-1',
        profileVersion: 1,
        role: 'thread',
        createdAt: Date.UTC(2026, 11, 10, 7, 1, 0),
      })
      .run();

    await seedSession('dispatched-1', {
      source: 'desktop',
      createdBySession: JSON.stringify({
        kind: 'session',
        sessionId: canonicalId,
        title: 'Cindy',
        botId: 'cindy-default',
        botName: 'Cindy',
      }),
    });

    await seedSession('delegated-single', { source: 'desktop' });
    await drizzleDb
      .insert(botDelegations)
      .values({
        id: 'del-1',
        requestingBotId: 'cindy-default',
        childSessionId: 'delegated-single',
        objective: 'check sync',
        status: 'running',
        runSequence: 1,
        createdAt: 100,
        updatedAt: 100,
      })
      .run();

    await seedSession('delegated-multi', { source: 'desktop' });
    await drizzleDb
      .insert(botDelegations)
      .values([
        {
          id: 'del-m1',
          requestingBotId: 'cindy-default',
          childSessionId: 'delegated-multi',
          objective: 'one',
          status: 'completed',
          runSequence: 1,
          createdAt: 100,
          updatedAt: 100,
        },
        {
          id: 'del-m2',
          requestingBotId: 'helper-2',
          targetBotId: 'helper-2',
          parentSessionId: otherCanonical,
          childSessionId: 'delegated-multi',
          objective: 'two',
          status: 'completed',
          runSequence: 2,
          createdAt: 101,
          updatedAt: 101,
        },
      ])
      .run();

    await seedSession('group-assistant-1', {
      source: 'desktop',
      createdBySession: JSON.stringify({
        kind: 'group',
        sessionId: 'group-root-1',
        groupId: 'grp-1',
        groupName: 'Design Team',
      }),
    });

    await seedSession('ordinary-user-1', { source: 'desktop' });
    await seedSession('hidden-dispatched', {
      source: 'desktop',
      createdBySession: JSON.stringify({
        kind: 'session',
        sessionId: hiddenCanonical,
        title: 'Hidden',
        botId: 'hidden-bot',
        botName: 'Hidden',
      }),
    });
    await seedSession('hidden-delegated', { source: 'desktop' });
    await drizzleDb
      .insert(botDelegations)
      .values({
        id: 'del-hidden',
        requestingBotId: 'hidden-bot',
        childSessionId: 'hidden-delegated',
        objective: 'check hidden',
        status: 'running',
        runSequence: 1,
        createdAt: 102,
        updatedAt: 102,
      })
      .run();

    expect(await resolveCallerBotOwnerForSchedule(canonicalId, drizzleDb)).toEqual({
      botId: 'cindy-default',
      sourceSessionId: canonicalId,
    });
    expect(await resolveCallerBotOwnerForSchedule('thread-1', drizzleDb)).toEqual({
      botId: 'cindy-default',
      sourceSessionId: 'thread-1',
    });
    expect(await resolveCallerBotOwnerForSchedule('dispatched-1', drizzleDb)).toEqual({
      botId: 'cindy-default',
      sourceSessionId: 'dispatched-1',
    });
    expect(await resolveCallerBotOwnerForSchedule('delegated-single', drizzleDb)).toEqual({
      botId: 'cindy-default',
      sourceSessionId: 'delegated-single',
    });
    expect(await resolveCallerBotOwnerForSchedule('delegated-multi', drizzleDb)).toBeNull();
    expect(await resolveCallerBotOwnerForSchedule('group-assistant-1', drizzleDb)).toBeNull();
    expect(await resolveCallerBotOwnerForSchedule('ordinary-user-1', drizzleDb)).toBeNull();
    expect(await resolveCallerBotOwnerForSchedule('deleting-bot-canonical', drizzleDb)).toBeNull();
    expect(await resolveBotProfileForScheduleOwner('hidden-bot', drizzleDb)).toBeNull();
    expect(await resolveCallerBotOwnerForSchedule(hiddenCanonical, drizzleDb)).toBeNull();
    expect(await resolveCallerBotOwnerForSchedule('hidden-dispatched', drizzleDb)).toBeNull();
    expect(await resolveCallerBotOwnerForSchedule('hidden-delegated', drizzleDb)).toBeNull();
    expect(
      await resolveScheduledBotOwner(
        makeSchedule({ id: 'hidden-stored-owner' }),
        {
          readStored: () => ({
            scheduleId: 'hidden-stored-owner',
            botId: 'hidden-bot',
            updatedAt: '2026-12-10T02:00:00.000Z',
          }),
          db: drizzleDb,
        },
      ),
    ).toBeNull();
  });

  it('falls back to teammate workspace for project schedules only when not dialogue-scoped', async () => {
    const canonicalId = await seedBot('cindy-default', 'Cindy');

    const botProjectSchedule = makeSchedule({
      id: 'ws-schedule',
      workspaceKind: 'project',
      workingDir: '/Users/dev/Cindy/owners/u1/bots/cindy-default/workspace',
    });
    expect(await resolveScheduledBotOwner(botProjectSchedule, { db: drizzleDb })).toEqual({
      botId: 'cindy-default',
      botName: 'Cindy',
      sourceSessionId: canonicalId,
      sourceTitle: 'Cindy',
    });

    const dialogueSchedule = makeSchedule({
      id: 'dlg-schedule',
      workspaceKind: 'dialogue',
      workingDir: '/Users/dev/Cindy/owners/u1/bots/cindy-default/workspace',
    });
    expect(await resolveScheduledBotOwner(dialogueSchedule, { db: drizzleDb })).toBeNull();

    const plainSchedule = makeSchedule({
      id: 'plain-schedule',
      workspaceKind: 'project',
      workingDir: '/Users/dev/workspaces/cindy',
    });
    expect(await resolveScheduledBotOwner(plainSchedule, { db: drizzleDb })).toBeNull();
  });

  it('Scenario A: reconciles active running and archived legacy schedule sessions without touching timestamps or opt-out flags, and enriches legacy targetSessionId', async () => {
    const canonicalId = await seedBot('cindy-default', 'Cindy');
    const storage = new FeishuScheduleStorage(() => drizzleDb, vi.fn());
    const schedule = makeSchedule({
      id: '875940fe-3029-4053-a5c0-c3dbf3a6ac37',
      targetSessionId: 'legacy-bound-target',
    });
    await storage.insert(schedule);

    const runningTs = Date.UTC(2026, 11, 10, 9, 10, 0);
    await seedSession('b2666de0-b2ba-4b61-a334-f44bfad647c1', {
      title: '每天同步 Cindy 官方更新',
      source: 'scheduler',
      status: 'active',
      createdAt: runningTs - 60_000,
      updatedAt: runningTs,
      lastActivityAt: runningTs,
      activeTurnStartedAt: runningTs,
      createdBySession: null,
    });
    await seedSession('archived-run-session', {
      title: '每天同步 Cindy 官方更新',
      source: 'scheduler',
      status: 'archived',
      createdAt: runningTs - 86_400_000,
      updatedAt: runningTs - 86_000_000,
      lastActivityAt: runningTs - 86_000_000,
      createdBySession: null,
    });
    await seedSession('unowned-archived-opt-out', {
      title: 'Opted-out run',
      source: 'scheduler',
      status: 'archived',
      createdBySession: null,
    });
    await seedSession('legacy-bound-target', {
      title: 'Nightly inspector',
      source: 'desktop',
      status: 'active',
      createdBySession: JSON.stringify({
        kind: 'session',
        sessionId: canonicalId,
        title: 'Cindy',
      }),
    });
    await seedSession('deleted-run-session', {
      title: 'Deleted run',
      source: 'scheduler',
      status: 'deleted',
      createdBySession: null,
    });

    await setTaskResponsibility(state.dir, 'cindy-default', 'unowned-archived-opt-out', false, () => {});

    await drizzleDb
      .insert(scheduleRuns)
      .values([
        {
          id: 'run-live',
          scheduleId: schedule.id,
          sessionId: 'b2666de0-b2ba-4b61-a334-f44bfad647c1',
          firedAt: runningTs,
          status: 'running',
          costAttribution: 'exact',
        },
        {
          id: 'run-archived',
          scheduleId: schedule.id,
          sessionId: 'archived-run-session',
          firedAt: runningTs - 86_400_000,
          finishedAt: runningTs - 86_000_000,
          status: 'success',
          costAttribution: 'exact',
        },
        {
          id: 'run-opt-out',
          scheduleId: schedule.id,
          sessionId: 'unowned-archived-opt-out',
          firedAt: runningTs - 172_800_000,
          status: 'success',
          costAttribution: 'exact',
        },
        {
          id: 'run-deleted',
          scheduleId: schedule.id,
          sessionId: 'deleted-run-session',
          firedAt: runningTs - 200_000_000,
          status: 'success',
          costAttribution: 'exact',
        },
      ])
      .run();

    await writeScheduledBotOwner(schedule.id, {
      botId: 'cindy-default',
      sourceSessionId: canonicalId,
    });

    const patched = vi.fn();
    const responsibilityChanged = vi.fn();
    const reconciled = await reconcileBotScheduledSessionsForSchedule(schedule, {
      db: drizzleDb,
      userDataRoot: state.dir,
      broadcastSessionPatched: patched,
      onBotResponsibilityChanged: responsibilityChanged,
      logger: createLogger(),
    });

    expect(reconciled.sort()).toEqual([
      'archived-run-session',
      'b2666de0-b2ba-4b61-a334-f44bfad647c1',
      'legacy-bound-target',
      'unowned-archived-opt-out',
    ]);

    const [liveAfter] = await drizzleDb
      .select()
      .from(sessions)
      .where(eq(sessions.id, 'b2666de0-b2ba-4b61-a334-f44bfad647c1'));
    expect(parseSessionCreatedBy(liveAfter!.createdBySession)).toEqual({
      kind: 'session',
      sessionId: canonicalId,
      title: 'Cindy',
      botId: 'cindy-default',
      botName: 'Cindy',
    });
    expect(liveAfter!.status).toBe('active');
    expect(liveAfter!.updatedAt).toBe(runningTs);
    expect(liveAfter!.lastActivityAt).toBe(runningTs);
    expect(liveAfter!.activeTurnStartedAt).toBe(runningTs);

    const [boundAfter] = await drizzleDb
      .select()
      .from(sessions)
      .where(eq(sessions.id, 'legacy-bound-target'));
    expect(parseSessionCreatedBy(boundAfter!.createdBySession)).toEqual({
      kind: 'session',
      sessionId: canonicalId,
      title: 'Cindy',
      botId: 'cindy-default',
      botName: 'Cindy',
    });

    const [deletedAfter] = await drizzleDb
      .select()
      .from(sessions)
      .where(eq(sessions.id, 'deleted-run-session'));
    expect(deletedAfter!.createdBySession).toBeNull();

    const responsibilities = await readTaskResponsibilities(state.dir, 'cindy-default');
    expect(responsibilities['b2666de0-b2ba-4b61-a334-f44bfad647c1']).toMatchObject({
      responsible: true,
      created: true,
    });
    expect(responsibilities['archived-run-session']).toMatchObject({
      responsible: true,
      created: true,
    });
    expect(responsibilities['unowned-archived-opt-out']).toMatchObject({
      responsible: false,
      created: true,
    });
    expect(responsibilities['deleted-run-session']).toBeUndefined();

    const scope = await readBotResponsibilityScope(state.dir, 'cindy-default', {
      drizzle: drizzleDb,
    } as never);
    expect(scope.delegatedSessionIds).toContain('unowned-archived-opt-out');
    expect(scope.sessionIds).not.toContain('unowned-archived-opt-out');
    expect(scope.sessionIds).toContain('b2666de0-b2ba-4b61-a334-f44bfad647c1');

    expect(patched).toHaveBeenCalledTimes(4);
    expect(responsibilityChanged).toHaveBeenCalledWith('cindy-default');

    const secondPass = await reconcileAllBotScheduledSessions([schedule], {
      db: drizzleDb,
      userDataRoot: state.dir,
      broadcastSessionPatched: patched,
      onBotResponsibilityChanged: responsibilityChanged,
      logger: createLogger(),
    });
    expect(secondPass).toEqual([]);
    expect(patched).toHaveBeenCalledTimes(4);
  });

  it('Scenario B: MakerScheduleRunner attributes newly spawned scheduler sessions to owning bot before onSessionCreated and leaves unowned schedules unattributed', async () => {
    const canonicalId = await seedBot('cindy-default', 'Cindy');
    const storage = new FeishuScheduleStorage(() => drizzleDb, vi.fn());
    const ownedSchedule = makeSchedule({ id: 'owned-sched' });
    const unownedSchedule = makeSchedule({ id: 'plain-sched', name: 'Plain user task' });
    await storage.insert(ownedSchedule);
    await storage.insert(unownedSchedule);
    await writeScheduledBotOwner(ownedSchedule.id, {
      botId: 'cindy-default',
      sourceSessionId: canonicalId,
    });

    const timeline: string[] = [];
    let sessionSeq = 0;

    const maker = {
      createSession: vi.fn(async (opts: { model?: string; workingDir?: string }) => {
        const id = `spawned-${++sessionSeq}`;
        await seedSession(id, {
          title: 'Spawned',
          source: 'desktop',
          model: opts.model ?? 'claude-sonnet-4-6',
          workingDir: opts.workingDir ?? '/Users/dev/workspaces/cindy',
        });
        const listeners: Array<(event: AgentEvent) => void> = [];
        return {
          id,
          agentKind: 'claude-code',
          stablePermissionModeState: { mode: 'bypassPermissions', generation: 0 },
          stablePlanModeState: { enabled: false, generation: 0 },
          send: vi.fn(async (_msg: unknown, sendOpts?: Parameters<Session['send']>[1]): Promise<SessionSendResult> => {
            await sendOpts?.onAccepted?.();
            queueMicrotask(() => {
              for (const listener of [...listeners]) listener({ type: 'done', data: {} });
            });
            return { accepted: true };
          }),
          onEvent(listener: (event: AgentEvent) => void) {
            listeners.push(listener);
            return () => {};
          },
          abort: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        } as unknown as Session;
      }),
      getSession: vi.fn(() => undefined),
      getSessionMeta: vi.fn(async () => null),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;

    const notifier: Notifier = { notify: vi.fn(async () => undefined) };
    const runner = new MakerScheduleRunner(
      {
        maker,
        getDb: () => drizzleDb,
        notifier,
        logger: createLogger(),
        onSessionCreated: (id) => {
          timeline.push(`onSessionCreated:${id}`);
        },
        resolveScheduledBotOwner: (schedule) => resolveScheduledBotOwner(schedule, { db: drizzleDb }),
        onBotScheduledSessionCreated: async (botId, sessionId) => {
          await recordBotScheduledSessionResponsibility(botId, sessionId, { userDataRoot: state.dir });
          timeline.push(`onBotScheduledSessionCreated:${botId}:${sessionId}`);
        },
      },
      {
        describeAgentDevice: () => null,
        remotePiNotFoundHint: () => 'missing-pi',
        terminalErrorText: () => 'error',
        shouldApplyExclusiveProviderRerouteLive: () => false,
        createMessage: vi.fn(async () => undefined as never),
        rewindPersistedUserMessageAfterClear: vi.fn(async () => undefined),
        getSessionRowSnapshot: vi.fn(async () => null),
        getLocalCodexRuntime: () => ({}),
        getSessionFsSnapshot: vi.fn(async () => null),
        touchUserSendInDb: vi.fn(async () => undefined),
        wireSessionToIpc: vi.fn(),
        isSessionInTurn: () => false,
        noteSilentStopUserSend: vi.fn(),
        onSilentStopSettled: vi.fn(() => () => {}),
        agentHandoffPending: { peek: () => false, consume: () => undefined } as never,
        resolveWorkingDir: async () => ({ ok: true, path: '/Users/dev/workspaces/cindy' }),
        releaseWorktree: vi.fn(async () => false as const),
        isManagedScheduledTarget: () => false,
        restoreScheduledTarget: vi.fn(async () => undefined),
      },
    );

    const ctx = (runId: string): FireContext => ({
      runId,
      firedAt: Date.UTC(2026, 11, 10, 9, 0, 0),
      signal: new AbortController().signal,
    });

    await runner.fire(ownedSchedule, ctx('run-owned'));
    await runner.fire(unownedSchedule, ctx('run-unowned'));

    expect(timeline).toEqual([
      'onBotScheduledSessionCreated:cindy-default:spawned-1',
      'onSessionCreated:spawned-1',
      'onSessionCreated:spawned-2',
    ]);

    const [ownedSession] = await drizzleDb.select().from(sessions).where(eq(sessions.id, 'spawned-1'));
    expect(ownedSession!.source).toBe('scheduler');
    expect(parseSessionCreatedBy(ownedSession!.createdBySession)).toEqual({
      kind: 'session',
      sessionId: canonicalId,
      title: 'Cindy',
      botId: 'cindy-default',
      botName: 'Cindy',
    });
    const ownedResp = await readTaskResponsibilities(state.dir, 'cindy-default');
    expect(ownedResp['spawned-1']).toMatchObject({ responsible: true, created: true });
    expect(ownedResp['spawned-2']).toBeUndefined();

    const [unownedSession] = await drizzleDb.select().from(sessions).where(eq(sessions.id, 'spawned-2'));
    expect(unownedSession!.source).toBe('scheduler');
    expect(unownedSession!.createdBySession).toBeNull();

    await storage.delete(ownedSchedule.id);
    expect(readScheduledBotOwner(ownedSchedule.id)).toBeNull();
  });
});
