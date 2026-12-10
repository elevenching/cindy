import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { getTableConfig, type AnySQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../localDb/dialogueWorkspace.js', () => ({
  ensureDialogueWorkspaceDir: (id: string) => `/dialogue/${id}`,
}));

import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import { setSessionOpeningModelAdmission } from '../../localDb/sessionOpening.js';
import { sessionCreateToRow } from '../../localDb/mapper.js';
import type { CreateWorktreeResp, DetectCwdResp, WorktreeMeta } from '../../worktree/types.js';
import { createDedicatedScheduleSessionProvisioner } from '../dedicatedScheduleSession.js';
import { parseSessionCreatedBy } from '../../../shared/sessionOrigin.js';

const { botDelegations, botProfiles, botSessionLinks, messages, sessions } = schema;

function createSqliteTableFromDrizzle(db: Database.Database, table: AnySQLiteTable): void {
  const config = getTableConfig(table);
  const cols = config.columns.map((col) => {
    const parts = [`"${col.name}"`, col.getSQLType()];
    if (col.primary) parts.push('PRIMARY KEY');
    return parts.join(' ');
  });
  db.exec(`CREATE TABLE "${config.name}" (${cols.join(', ')})`);
}

describe('createDedicatedScheduleSessionProvisioner', () => {
  let tmpDir = '';
  let sqlite: Database.Database | null = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedicated-schedule-session-'));
    sqlite = new Database(':memory:');
    createSqliteTableFromDrizzle(sqlite, sessions);
    createSqliteTableFromDrizzle(sqlite, botSessionLinks);
    createSqliteTableFromDrizzle(sqlite, botProfiles);
    createSqliteTableFromDrizzle(sqlite, botDelegations);
    createSqliteTableFromDrizzle(sqlite, messages);
    const client = createDbClientForHandle({
      db: sqlite,
      drizzle: drizzle(sqlite, { schema }),
    });
    setCurrentDbClient(client, 'test-owner');
    setSessionOpeningModelAdmission(async (body) => ({
      ...body,
      model: body.model || 'claude-sonnet-4-6',
      effort: body.effort ?? '',
    }));
  });

  afterEach(() => {
    clearCurrentDbClient();
    sqlite?.close();
    sqlite = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function seedSourceSession(
    id: string,
    overrides: Partial<typeof sessions.$inferInsert> = {},
  ) {
    const db = drizzle(sqlite!, { schema });
    const base = sessionCreateToRow(id, {
      title: 'Source task',
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      permissionMode: 'auto',
      workspaceKind: 'project',
      projectDir: '/repo',
      workingDir: '/repo',
    }, Date.now());
    await db
      .insert(sessions)
      .values({ ...base, ...overrides })
      .run();
  }

  function makeWorktreeMeta(sessionId: string, wtPath: string, baseRepo = '/repo'): WorktreeMeta {
    return {
      sessionId,
      baseRepo,
      path: wtPath,
      branch: `cindy/${sessionId}`,
      name: sessionId,
      sourceBranch: 'origin/main',
      createdAt: new Date().toISOString(),
    };
  }

  function makeHarness(opts: {
    detectCwd?: (cwd: string) => Promise<DetectCwdResp>;
    getForSession?: (id: string) => WorktreeMeta | null;
    projectDir?: string | null;
    createWorktree?: () => Promise<CreateWorktreeResp>;
    modelGroupStart?: NonNullable<Parameters<typeof createDedicatedScheduleSessionProvisioner>[0]['modelGroupStart']>;
    captureBotCreation?: Parameters<typeof createDedicatedScheduleSessionProvisioner>[0]['captureBotCreation'];
  } = {}) {
    const broadcastCreated = vi.fn();
    const discardedWorktrees = new Set<string>();
    const discardWorktree = vi.fn(async (sessionId: string, worktreePath: string) => {
      const db = drizzle(sqlite!, { schema });
      const row = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).get();
      if (!row) discardedWorktrees.add(worktreePath);
    });
    const removeEmptyDialogueDir = vi.fn();
    let seq = 0;

    const provision = createDedicatedScheduleSessionProvisioner({
      captureOwner: () => () => {},
      captureBotCreation: opts.captureBotCreation ?? (async () => null),
      resolveSessionProject: async () => {
        const dir = opts.projectDir === undefined ? '/repo' : opts.projectDir;
        return dir === null ? { ok: true as const, projectDir: null } : { ok: true as const, projectDir: dir };
      },
      validateWorkingDir: async (dir) => ({ ok: true as const, dir }),
      worktree: {
        getForSession: opts.getForSession ?? (() => null),
        listAll: () => [],
        detectCwd:
          opts.detectCwd ??
          (async () => ({
            gitInstalled: true,
            isGitRepo: true,
            repoRoot: '/repo',
            isInsideWorktree: false,
            currentBranch: 'main',
          })),
        suggestName: async () => 'pr-follow',
        listBranches: async () => ({ current: 'main', branches: ['main'] }),
        resolveCommit: async () => 'abc123',
        createWorktree: async (req) => {
          if (opts.createWorktree) return opts.createWorktree();
          return {
            ok: true as const,
            meta: makeWorktreeMeta(req.sessionId, `/repo/.cindy-worktrees/${req.name}`, req.baseRepo),
          };
        },
      },
      discardWorktree,
      removeEmptyDialogueDir,
      ...(opts.modelGroupStart ? { modelGroupStart: opts.modelGroupStart } : {}),
      broadcastCreated,
      createId: () => `dedicated-${++seq}`,
    });

    return { provision, broadcastCreated, discardWorktree, discardedWorktrees, removeEmptyDialogueDir };
  }

  it('waits for checkout before publishing a schedulable session and inherits permissionMode without escalation', async () => {
    await seedSourceSession('src-1', {
      permissionMode: 'ask',
      title: 'Main PR work',
      agentDeviceId: 'dev-remote',
    });
    const meta = makeWorktreeMeta('dedicated-1', '/repo/.cindy-worktrees/pr-647');
    const checkoutStarted = Promise.withResolvers<void>();
    const checkoutResult = Promise.withResolvers<CreateWorktreeResp>();
    const harness = makeHarness({
      createWorktree: () => {
        checkoutStarted.resolve();
        return checkoutResult.promise;
      },
    });

    const pending = harness.provision({
      sourceSessionId: 'src-1',
      title: '#647 Mac dmg build',
      useWorktree: 'auto',
    });
    await checkoutStarted.promise;
    const db = drizzle(sqlite!, { schema });
    const [beforeCheckout] = await db.select().from(sessions).where(eq(sessions.id, 'dedicated-1')).limit(1);
    expect(beforeCheckout).toBeUndefined();

    checkoutResult.resolve({ ok: true, meta });
    const result = await pending;

    expect(result.sessionId).toBe('dedicated-1');
    expect(result.worktreeStatus).toBe('ready');
    expect(result.worktreePath).toBe('/repo/.cindy-worktrees/pr-647');
    expect(harness.broadcastCreated).not.toHaveBeenCalled();

    const [row] = await db.select().from(sessions).where(eq(sessions.id, 'dedicated-1')).limit(1);
    expect(row).toBeDefined();
    expect(row!.permissionMode).toBe('ask');
    expect(row!.agentDeviceId).toBe('dev-remote');
    expect(row!.title).toBe('#647 Mac dmg build');
    expect(row!.createdBySession).toContain('src-1');
    expect(row!.workingDir).toBe(meta.path);
    expect(row!.worktreePath).toBe(meta.path);

    result.commit?.();
    expect(harness.broadcastCreated).toHaveBeenCalledExactlyOnceWith('dedicated-1');

    await result.rollback();
    expect(harness.discardWorktree).toHaveBeenCalledWith('dedicated-1', meta.path);
    const [afterRollback] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, 'dedicated-1'))
      .limit(1);
    expect(afterRollback).toBeUndefined();
  });

  it('fails closed without a schedulable session if checkout fails in auto mode', async () => {
    await seedSourceSession('src-bg', { permissionMode: 'plan' });
    const harness = makeHarness({
      createWorktree: async () => ({ ok: false, error: { kind: 'unknown', message: 'Checkout failed' } }),
    });

    await expect(harness.provision({
      sourceSessionId: 'src-bg',
      title: '#648 Huge repo PR',
      useWorktree: 'auto',
    })).rejects.toThrow('[WORKTREE_UNAVAILABLE] Checkout failed');
    expect(harness.broadcastCreated).not.toHaveBeenCalled();
    const db = drizzle(sqlite!, { schema });
    const [after] = await db.select().from(sessions).where(eq(sessions.id, 'dedicated-1')).limit(1);
    expect(after).toBeUndefined();
  });

  it('allows non-git workspace directories under useWorktree="auto" but fails closed when useWorktree=true or inside an unregistered worktree', async () => {
    await seedSourceSession('src-multirepo', {
      projectDir: '/workspace/Cindy',
      workingDir: '/workspace/Cindy',
    });
    const nonGit = makeHarness({
      projectDir: '/workspace/Cindy',
      detectCwd: async () => ({
        gitInstalled: true,
        isGitRepo: false,
        isInsideWorktree: false,
      }),
    });

    const autoOk = await nonGit.provision({
      sourceSessionId: 'src-multirepo',
      title: 'Multi-repo PR',
      useWorktree: 'auto',
    });
    expect(autoOk.worktreeStatus).toBe('skipped-non-git');
    expect(autoOk.worktreePath).toBeNull();

    await expect(
      nonGit.provision({
        sourceSessionId: 'src-multirepo',
        title: 'Strict worktree',
        useWorktree: true,
      }),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE]');

    const unreg = makeHarness({
      projectDir: '/workspace/Cindy',
      detectCwd: async () => ({
        gitInstalled: true,
        isGitRepo: true,
        repoRoot: '/tmp/unreg-wt',
        isInsideWorktree: true,
        currentBranch: 'feat/x',
      }),
    });
    await expect(
      unreg.provision({
        sourceSessionId: 'src-multirepo',
        title: 'Unregistered worktree',
        useWorktree: 'auto',
      }),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE]');
  });

  it('uses baseRepo instead of source task worktree when useWorktree=false', async () => {
    await seedSourceSession('src-wt', {
      projectDir: '/repo',
      workingDir: '/repo/.cindy-worktrees/src-wt',
    });
    const h = makeHarness({
      getForSession: (id) =>
        id === 'src-wt' ? makeWorktreeMeta('src-wt', '/repo/.cindy-worktrees/src-wt', '/repo') : null,
    });

    const res = await h.provision({
      sourceSessionId: 'src-wt',
      title: 'No worktree task',
      useWorktree: false,
    });
    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row!.workingDir).toBe('/repo');
    expect(row!.worktreePath).toBeNull();
  });

  it('rejects deleted, hidden, SSH, review, plugin-page, and internal group source sessions', async () => {
    await seedSourceSession('src-deleted', { status: 'deleted' });
    await seedSourceSession('src-hidden', { hiddenAt: Date.now() });
    await seedSourceSession('src-ssh', { remoteHostId: 'ssh-1' });
    await seedSourceSession('src-review', { source: 'review' });
    await seedSourceSession('src-page', { source: 'plugin-page', agentKind: '' });
    await seedSourceSession('src-group');
    const db = drizzle(sqlite!, { schema });
    await db
      .insert(botSessionLinks)
      .values({
        id: 'link-1',
        sessionId: 'src-group',
        botId: 'bot-1',
        role: 'group',
        createdAt: Date.now(),
      })
      .run();

    const h = makeHarness();
    await expect(h.provision({ sourceSessionId: 'missing' })).rejects.toThrow('[NOT_FOUND]');
    await expect(h.provision({ sourceSessionId: 'src-deleted' })).rejects.toThrow('[NOT_FOUND]');
    await expect(h.provision({ sourceSessionId: 'src-hidden' })).rejects.toThrow('[NOT_FOUND]');
    await expect(h.provision({ sourceSessionId: 'src-ssh' })).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
    await expect(h.provision({ sourceSessionId: 'src-review' })).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
    await expect(h.provision({ sourceSessionId: 'src-page' })).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
    await expect(h.provision({ sourceSessionId: 'src-group' })).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
  });

  it('removes the unsent row before the worktree guard checks for references', async () => {
    await seedSourceSession('src-base', { permissionMode: 'auto' });
    const h = makeHarness();

    const res = await h.provision({
      sourceSessionId: 'src-base',
      title: '#650 Explicit base',
      useWorktree: true,
      baseRef: 'origin/release-1.0',
    });
    expect(res.worktreeStatus).toBe('ready');
    expect(res.worktreePath).toBe('/repo/.cindy-worktrees/pr-follow');

    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row!.workingDir).toBe('/repo/.cindy-worktrees/pr-follow');
    expect(row!.worktreePath).toBe('/repo/.cindy-worktrees/pr-follow');

    await res.rollback();
    expect(h.discardWorktree).toHaveBeenCalledWith(res.sessionId, '/repo/.cindy-worktrees/pr-follow');
    expect(h.discardedWorktrees.has('/repo/.cindy-worktrees/pr-follow')).toBe(true);
    const [after] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(after).toBeUndefined();
  });

  it('preserves the worktree when rollback cannot remove a task that has been used', async () => {
    await seedSourceSession('src-used');
    const harness = makeHarness();
    const result = await harness.provision({ sourceSessionId: 'src-used', useWorktree: true });
    const db = drizzle(sqlite!, { schema });
    const usedAt = Date.now();
    await db.update(sessions).set({ userSendAt: usedAt }).where(eq(sessions.id, result.sessionId));

    await result.rollback();

    const row = await db.select().from(sessions).where(eq(sessions.id, result.sessionId)).get();
    expect(row?.userSendAt).toBe(usedAt);
    expect(row?.worktreePath).toBe(result.worktreePath);
    expect(harness.discardWorktree).not.toHaveBeenCalled();
  });

  it('opens a fresh dialogue session for a dialogue source under useWorktree="auto" and cleans up on rollback', async () => {
    await seedSourceSession('src-dlg', {
      workspaceKind: 'dialogue',
      projectDir: null,
      workingDir: '/dialogues/src-dlg',
      permissionMode: 'ask',
    });
    const h = makeHarness({ projectDir: null });

    const res = await h.provision({
      sourceSessionId: 'src-dlg',
      title: 'Dialogue follow',
      useWorktree: 'auto',
    });
    expect(res.worktreeStatus).toBe('skipped-non-git');
    expect(res.worktreePath).toBeNull();

    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row!.workspaceKind).toBe('dialogue');
    expect(row!.workingDir).toBe(`/dialogue/${res.sessionId}`);

    await res.rollback();
    expect(h.removeEmptyDialogueDir).toHaveBeenCalledWith(res.sessionId, row!.workingDir);
    const [after] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(after).toBeUndefined();
  });

  it('resolves modelGroup onto the dedicated session row and attaches only on commit', async () => {
    await seedSourceSession('src-mg', {
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      agentDeviceId: 'dev-old',
    });
    const prepare = vi.fn(async () => ({
      route: {
        agentKind: 'codex' as const,
        model: 'gpt-6.2-sol',
        providerId: 'openai-b',
        effort: 'xhigh',
        fastMode: 'ultrafast' as const,
        agentDeviceId: null,
      },
      token: 'tok-dedicated-1',
    }));
    const attach = vi.fn();
    const h = makeHarness({ modelGroupStart: { prepare, attach } });

    const res = await h.provision({
      sourceSessionId: 'src-mg',
      title: 'PR #700 follow',
      useWorktree: false,
      modelGroup: 'src:auto:openai:gpt-6.2-sol',
      modelRoute: {
        agentKind: 'codex',
        model: 'gpt-6.2-sol',
        providerId: 'openai-a',
        effort: 'xhigh',
        fastMode: 'ultrafast',
        agentDeviceId: '',
        localOnly: true,
      },
    });
    expect(prepare).toHaveBeenCalledWith('src:auto:openai:gpt-6.2-sol', {
      scheduled: true,
      keptModelName: 'gpt-6.2-sol',
      localOnly: true,
      context: { effort: 'xhigh', fastMode: 'ultrafast' },
    });
    expect(attach).not.toHaveBeenCalled();

    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-6.2-sol',
      providerId: 'openai-b',
      effort: 'xhigh',
      fastMode: 'ultrafast',
      agentDeviceId: null,
    });

    await res.commit?.();
    expect(attach).toHaveBeenCalledExactlyOnceWith(res.sessionId, 'tok-dedicated-1');
    expect(h.broadcastCreated).toHaveBeenCalledExactlyOnceWith(res.sessionId);
  });

  it('falls back to schedule modelRoute when modelGroup has no route, and never attaches on rollback', async () => {
    await seedSourceSession('src-mg-fallback', {
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });
    const prepare = vi.fn(async () => ({ token: 'tok-unavailable' }));
    const attach = vi.fn();
    const h = makeHarness({ modelGroupStart: { prepare, attach } });

    const res = await h.provision({
      sourceSessionId: 'src-mg-fallback',
      title: 'PR #701 follow',
      useWorktree: false,
      modelGroup: 'daily',
      modelRoute: {
        agentKind: 'codex',
        model: 'gpt-fallback',
        providerId: 'openai-fallback',
        effort: 'high',
        fastMode: true,
        agentDeviceId: '',
      },
    });
    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-fallback',
      providerId: 'openai-fallback',
      effort: 'high',
      fastMode: true,
      agentDeviceId: null,
    });

    await res.rollback();
    expect(attach).not.toHaveBeenCalled();
    const [after] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(after).toBeUndefined();
  });

  it('inherits botId and botName onto dedicated sessions from bot-dispatched and single-delegation source sessions', async () => {
    const db = drizzle(sqlite!, { schema });
    const now = Date.now();
    await db.insert(botProfiles).values({
      id: 'cindy-default',
      displayName: 'Cindy',
      description: '',
      avatar: '🤖',
      avatarColor: 'violet',
      status: 'active',
      currentVersion: 1,
      createdAt: now,
      updatedAt: now,
    });
    await seedSourceSession('src-dispatched', {
      title: 'Bot Child Task',
      createdBySession: JSON.stringify({
        kind: 'session',
        sessionId: 'canonical-cindy',
        title: 'Cindy',
        botId: 'cindy-default',
        botName: 'Cindy',
      }),
    });
    await seedSourceSession('src-delegated', { title: 'Delegated Child Task' });
    await db.insert(botDelegations).values({
      id: 'del-src',
      requestingBotId: 'cindy-default',
      childSessionId: 'src-delegated',
      objective: 'follow',
      status: 'running',
      runSequence: 1,
      createdAt: now,
      updatedAt: now,
    });

    const recorded: Array<{ sessionId: string; botId?: string }> = [];
    const h = makeHarness({
      captureBotCreation: async (sourceSessionId, botId) => async (createdSessionId) => {
        recorded.push({ sessionId: createdSessionId, botId });
        void sourceSessionId;
      },
    });

    const fromDispatched = await h.provision({
      sourceSessionId: 'src-dispatched',
      title: 'Sync Follow',
      useWorktree: false,
    });
    await fromDispatched.commit?.();

    const fromDelegated = await h.provision({
      sourceSessionId: 'src-delegated',
      title: 'Delegated Follow',
      useWorktree: false,
    });
    await fromDelegated.commit?.();

    const [rowDispatched] = await db.select().from(sessions).where(eq(sessions.id, fromDispatched.sessionId)).limit(1);
    expect(parseSessionCreatedBy(rowDispatched?.createdBySession ?? null)).toMatchObject({
      sessionId: 'src-dispatched',
      botId: 'cindy-default',
      botName: 'Cindy',
    });

    const [rowDelegated] = await db.select().from(sessions).where(eq(sessions.id, fromDelegated.sessionId)).limit(1);
    expect(parseSessionCreatedBy(rowDelegated?.createdBySession ?? null)).toMatchObject({
      sessionId: 'src-delegated',
      botId: 'cindy-default',
      botName: 'Cindy',
    });

    expect(recorded).toEqual([
      { sessionId: fromDispatched.sessionId, botId: 'cindy-default' },
      { sessionId: fromDelegated.sessionId, botId: 'cindy-default' },
    ]);
  });

  it('applies explicit ownerBotId onto dedicated sessions and ignores hidden or deleting bots', async () => {
    const db = drizzle(sqlite!, { schema });
    const now = Date.now();
    await db.insert(botProfiles).values([
      {
        id: 'bot-a',
        displayName: 'Bot A',
        description: '',
        avatar: '🤖',
        avatarColor: 'violet',
        status: 'active',
        currentVersion: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'bot-b',
        displayName: 'Bot B',
        description: '',
        avatar: '🤖',
        avatarColor: 'blue',
        status: 'active',
        currentVersion: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'bot-hidden',
        displayName: 'Hidden Bot',
        description: '',
        avatar: '🤖',
        avatarColor: 'gray',
        status: 'active',
        hiddenAt: now,
        currentVersion: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'bot-deleting',
        displayName: 'Deleting Bot',
        description: '',
        avatar: '🤖',
        avatarColor: 'red',
        status: 'deleting',
        currentVersion: 1,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await seedSourceSession('src-ordinary', { title: 'Ordinary Chat' });
    await seedSourceSession('src-bot-a', {
      title: 'Bot A Dispatched',
      createdBySession: JSON.stringify({
        kind: 'session',
        sessionId: 'canonical-a',
        title: 'Bot A',
        botId: 'bot-a',
        botName: 'Bot A',
      }),
    });
    await seedSourceSession('src-hidden-link', { title: 'Hidden Linked Thread' });
    await db.insert(botSessionLinks).values({
      id: 'link-hidden',
      botId: 'bot-hidden',
      sessionId: 'src-hidden-link',
      profileVersion: 1,
      role: 'thread',
      createdAt: now,
    });
    await seedSourceSession('src-hidden-origin', {
      title: 'Hidden Origin Child',
      createdBySession: JSON.stringify({
        kind: 'session',
        sessionId: 'canonical-hidden',
        title: 'Hidden Bot',
        botId: 'bot-hidden',
        botName: 'Hidden Bot',
      }),
    });
    await seedSourceSession('src-hidden-delegation', { title: 'Hidden Delegation Child' });
    await db.insert(botDelegations).values({
      id: 'del-hidden',
      requestingBotId: 'bot-hidden',
      childSessionId: 'src-hidden-delegation',
      objective: 'hidden',
      status: 'running',
      runSequence: 1,
      createdAt: now,
      updatedAt: now,
    });

    const recorded: Array<{ sessionId: string; botId?: string }> = [];
    const h = makeHarness({
      captureBotCreation: async (_sourceSessionId, botId) => async (createdSessionId) => {
        recorded.push({ sessionId: createdSessionId, botId });
      },
    });

    const ordinaryOwned = await h.provision({
      sourceSessionId: 'src-ordinary',
      title: 'Ordinary -> Bot B',
      useWorktree: false,
      ownerBotId: 'bot-b',
    });
    await ordinaryOwned.commit?.();
    const [ordinaryRow] = await db.select().from(sessions).where(eq(sessions.id, ordinaryOwned.sessionId)).limit(1);
    expect(parseSessionCreatedBy(ordinaryRow?.createdBySession ?? null)).toMatchObject({
      sessionId: 'src-ordinary',
      botId: 'bot-b',
      botName: 'Bot B',
    });

    const crossBot = await h.provision({
      sourceSessionId: 'src-bot-a',
      title: 'Bot A -> Bot B',
      useWorktree: false,
      ownerBotId: 'bot-b',
    });
    await crossBot.commit?.();
    const [crossRow] = await db.select().from(sessions).where(eq(sessions.id, crossBot.sessionId)).limit(1);
    expect(parseSessionCreatedBy(crossRow?.createdBySession ?? null)).toMatchObject({
      sessionId: 'src-bot-a',
      botId: 'bot-b',
      botName: 'Bot B',
    });

    await expect(
      h.provision({
        sourceSessionId: 'src-ordinary',
        title: 'Bad hidden owner',
        useWorktree: false,
        ownerBotId: 'bot-hidden',
      }),
    ).rejects.toThrow('[INVALID_PARAMS]');
    await expect(
      h.provision({
        sourceSessionId: 'src-ordinary',
        title: 'Bad deleting owner',
        useWorktree: false,
        ownerBotId: 'bot-deleting',
      }),
    ).rejects.toThrow('[INVALID_PARAMS]');
    await expect(
      h.provision({
        sourceSessionId: 'src-ordinary',
        title: 'Blank owner',
        useWorktree: false,
        ownerBotId: '   ',
      }),
    ).rejects.toThrow('[INVALID_PARAMS]');

    for (const hiddenSource of ['src-hidden-link', 'src-hidden-origin', 'src-hidden-delegation']) {
      const hiddenRes = await h.provision({
        sourceSessionId: hiddenSource,
        title: `Plain from ${hiddenSource}`,
        useWorktree: false,
      });
      await hiddenRes.commit?.();
      const [row] = await db.select().from(sessions).where(eq(sessions.id, hiddenRes.sessionId)).limit(1);
      expect(parseSessionCreatedBy(row?.createdBySession ?? null)?.botId).toBeUndefined();
    }

    expect(recorded).toEqual([
      { sessionId: ordinaryOwned.sessionId, botId: 'bot-b' },
      { sessionId: crossBot.sessionId, botId: 'bot-b' },
    ]);
  });
});
