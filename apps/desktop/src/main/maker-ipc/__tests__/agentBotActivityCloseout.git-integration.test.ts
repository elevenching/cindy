import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { cleanupCloseoutWorktree, inspectCloseoutWorktree, keepCloseoutWorktree, pruneCloseoutWorktreeRegistration, verifyCloseoutRecycle } from '../agentBotActivityCloseout.js';
import { gitExec } from '../../worktree/gitExec.js';
import type { WorktreeMeta } from '../../worktree/types.js';
import type { WorktreeRecycleRecord } from '../../worktree/recycleJournal.js';
import * as worktreeStore from '../../worktree/worktreeStore.js';

it('preserves a deliverable, local changes, and unintegrated commits, and verifies actual worktree and branch removal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-bot-closeout-'));
  const baseRepo = join(root, 'project');
  const path = join(root, 'activity-worktree');
  const meta: WorktreeMeta = {
    sessionId: 'execution', name: 'example', baseRepo, path, branch: 'cindy/example',
    sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: 'test' },
  };
  const commit = (...args: string[]) => gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', ...args], path);
  try {
    await gitExec(['init', '-b', 'main', baseRepo], root);
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '--allow-empty', '-m', 'base'], baseRepo);
    await gitExec(['worktree', 'add', '-b', meta.branch, path, 'main'], baseRepo);
    const record = { meta, phase: 'removed' } as WorktreeRecycleRecord;
    expect((await inspectCloseoutWorktree(meta, [])).status).toBe('clean_merged');
    expect(await keepCloseoutWorktree(meta, [])).toBeUndefined();
    expect((await inspectCloseoutWorktree(meta, [join(path, 'report')])).status).toBe('deliverable_inside');
    expect(await keepCloseoutWorktree(meta, [join(path, 'report')])).toBe('files');
    const alias = join(root, 'external');
    await symlink(path, alias, 'junction');
    expect(await keepCloseoutWorktree(meta, [alias])).toBe('files');
    expect(await keepCloseoutWorktree(meta, [join(path, '..proof')])).toBe('files');
    expect(await keepCloseoutWorktree(meta, [join(root, 'missing')])).toBe('unverified');
    expect(await keepCloseoutWorktree(meta, [baseRepo])).toBeUndefined();
    expect(await keepCloseoutWorktree({ ...meta, branch: 'cindy/replaced' }, [])).toBe('protected');
    await writeFile(join(path, 'changes'), 'owned user content');
    expect(await inspectCloseoutWorktree(meta, [])).toMatchObject({ status: 'dirty_files', keepReason: 'files', onlyUntracked: true });
    expect(await keepCloseoutWorktree(meta, [])).toBe('files');
    await gitExec(['add', 'changes'], path);
    await commit('-m', 'unintegrated');
    expect(await inspectCloseoutWorktree(meta, [])).toMatchObject({ status: 'unmerged_branch', keepReason: 'unmerged' });
    expect(await keepCloseoutWorktree(meta, [])).toBe('unmerged');
    await gitExec(['merge', '--ff-only', meta.branch], baseRepo);
    expect(await inspectCloseoutWorktree(meta, [])).toMatchObject({ status: 'clean_merged' });
    expect(await keepCloseoutWorktree(meta, [])).toBeUndefined();
    expect(await verifyCloseoutRecycle(record)).toBe(false);
    await gitExec(['worktree', 'remove', path], baseRepo);
    expect(await verifyCloseoutRecycle(record)).toBe(false);
    await gitExec(['branch', '-d', meta.branch], baseRepo);
    expect(await verifyCloseoutRecycle(record)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('ignores gitignored worktree contents while still blocking real local changes and unmerged commits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-bot-closeout-ignored-'));
  const baseRepo = join(root, 'project');
  const path = join(root, 'activity-worktree');
  const meta: WorktreeMeta = {
    sessionId: 'ignored-execution', name: 'example', baseRepo, path, branch: 'cindy/ignored',
    sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: 'test' },
  };
  const git = (...args: string[]) => gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', ...args], path);
  try {
    await gitExec(['init', '-b', 'main', baseRepo], root);
    await writeFile(join(baseRepo, '.gitignore'), '.agents/\nnode_modules/\n*.log\n');
    await writeFile(join(baseRepo, 'tracked.txt'), 'v1\n');
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'add', '.gitignore', 'tracked.txt'], baseRepo);
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-m', 'base'], baseRepo);
    await gitExec(['worktree', 'add', '-b', meta.branch, path, 'main'], baseRepo);
    await mkdir(join(path, '.agents', 'skills'), { recursive: true });
    await mkdir(join(path, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(path, '.agents', 'skills', 'index.md'), 'ignored agent state');
    await writeFile(join(path, 'node_modules', 'pkg', 'index.js'), 'ignored dependency');
    await writeFile(join(path, 'debug.log'), 'ignored log');
    expect(await inspectCloseoutWorktree(meta, [])).toEqual({ status: 'clean_merged', branch: meta.branch, sourceBranch: meta.sourceBranch });
    expect(await keepCloseoutWorktree(meta, [])).toBeUndefined();
    await writeFile(join(path, 'tracked.txt'), 'v2\n');
    expect(await inspectCloseoutWorktree(meta, [])).toMatchObject({
      status: 'dirty_files', keepReason: 'files', dirtyCount: 1, dirtySample: [' M tracked.txt'],
    });
    await writeFile(join(path, 'untracked.txt'), 'untracked');
    expect(await inspectCloseoutWorktree(meta, [])).toMatchObject({
      status: 'dirty_files', keepReason: 'files', onlyUntracked: false, dirtyCount: 2, dirtySample: [' M tracked.txt', '?? untracked.txt'],
    });
    await git('add', 'tracked.txt', 'untracked.txt');
    await git('commit', '-m', 'unintegrated');
    expect(await inspectCloseoutWorktree(meta, [])).toMatchObject({ status: 'unmerged_branch', keepReason: 'unmerged' });
    await gitExec(['merge', '--ff-only', meta.branch], baseRepo);
    expect(await inspectCloseoutWorktree(meta, [])).toMatchObject({ status: 'clean_merged' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('treats a missing worktree directory as removed and clears its stale registration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-bot-closeout-missing-'));
  const baseRepo = join(root, 'project');
  const path = join(root, 'activity-worktree');
  const meta: WorktreeMeta = {
    sessionId: 'missing-execution', name: 'example', baseRepo, path, branch: 'cindy/example',
    sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: 'test' },
  };
  const records: Record<string, WorktreeMeta> = { [meta.sessionId]: meta };
  worktreeStore._setStoreForTests({
    get: () => records,
    set: () => {},
  });
  try {
    expect(worktreeStore.get(meta.sessionId)).toMatchObject({ path });
    const inspection = await inspectCloseoutWorktree(meta, [], { onRemoved: pruneCloseoutWorktreeRegistration });
    expect(inspection).toEqual({ status: 'removed', branch: meta.branch, sourceBranch: meta.sourceBranch });
    expect(worktreeStore.get(meta.sessionId)).toBeNull();
  } finally {
    worktreeStore._setStoreForTests(null);
    await rm(root, { recursive: true, force: true });
  }
});


it('cleans merged worktrees and managed branches while preserving dirty worktrees and unmerged branches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-bot-closeout-cleanup-'));
  const baseRepo = join(root, 'project');
  const records: Record<string, WorktreeMeta> = {};
  worktreeStore._setStoreForTests({
    get: () => records,
    set: (_key: string, value: Record<string, WorktreeMeta>) => {
      for (const key of Object.keys(records)) delete records[key];
      Object.assign(records, value);
    },
  });
  const metaFor = (sessionId: string, name: string): WorktreeMeta => {
    const path = join(root, sessionId);
    const meta: WorktreeMeta = {
      sessionId, name, baseRepo, path, branch: 'cindy/' + name,
      sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: 'test' },
    };
    records[sessionId] = meta;
    return meta;
  };
  const git = (...args: string[]) => gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', ...args], baseRepo);
  const branchExists = async (branch: string) => gitExec(['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], baseRepo)
    .then(() => true, () => false);
  try {
    await gitExec(['init', '-b', 'main', baseRepo], root);
    await git('commit', '--allow-empty', '-m', 'base');
    const clean = metaFor('clean', 'clean');
    await git('worktree', 'add', '-b', clean.branch, clean.path, 'main');
    await writeFile(join(clean.path, 'merged.txt'), 'merged');
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'add', 'merged.txt'], clean.path);
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-m', 'merged'], clean.path);
    await git('merge', '--ff-only', clean.branch);
    const removedClean = await cleanupCloseoutWorktree(clean, [], async meta => {
      await gitExec(['worktree', 'remove', meta.path], baseRepo);
    });
    expect(removedClean).toMatchObject({ status: 'removed' });
    expect(await branchExists(clean.branch)).toBe(false);
    expect(worktreeStore.get(clean.sessionId)).toBeNull();

    const dirty = metaFor('dirty', 'dirty');
    await git('worktree', 'add', '-b', dirty.branch, dirty.path, 'main');
    await writeFile(join(dirty.path, 'draft.txt'), 'draft');
    const removeDirty = async () => { throw new Error('dirty worktree must not be removed'); };
    expect(await cleanupCloseoutWorktree(dirty, [], removeDirty)).toMatchObject({ status: 'dirty_files', keepReason: 'files' });
    expect(await branchExists(dirty.branch)).toBe(true);

    const unmerged = metaFor('unmerged', 'unmerged');
    await git('worktree', 'add', '-b', unmerged.branch, unmerged.path, 'main');
    await writeFile(join(unmerged.path, 'pending.txt'), 'pending');
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'add', 'pending.txt'], unmerged.path);
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-m', 'unmerged'], unmerged.path);
    expect(await cleanupCloseoutWorktree(unmerged, [], removeDirty)).toMatchObject({ status: 'unmerged_branch', keepReason: 'unmerged' });
    expect(await branchExists(unmerged.branch)).toBe(true);

    const missingUnmerged = metaFor('missing-unmerged', 'missing-unmerged');
    await git('worktree', 'add', '-b', missingUnmerged.branch, missingUnmerged.path, 'main');
    await writeFile(join(missingUnmerged.path, 'pending.txt'), 'pending');
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'add', 'pending.txt'], missingUnmerged.path);
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-m', 'missing unmerged'], missingUnmerged.path);
    await rm(missingUnmerged.path, { recursive: true, force: true });
    await git('worktree', 'prune');
    expect(await cleanupCloseoutWorktree(missingUnmerged, [], removeDirty)).toMatchObject({ status: 'unmerged_branch', keepReason: 'unmerged' });
    expect(await branchExists(missingUnmerged.branch)).toBe(true);

    const missingClean = metaFor('missing-clean', 'missing-clean');
    await git('worktree', 'add', '-b', missingClean.branch, missingClean.path, 'main');
    await writeFile(join(missingClean.path, 'missing-clean.txt'), 'missing clean');
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'add', 'missing-clean.txt'], missingClean.path);
    await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-m', 'missing clean'], missingClean.path);
    await git('merge', '--ff-only', missingClean.branch);
    await rm(missingClean.path, { recursive: true, force: true });
    await git('worktree', 'prune');
    expect(await cleanupCloseoutWorktree(missingClean, [], removeDirty)).toMatchObject({ status: 'removed' });
    expect(await branchExists(missingClean.branch)).toBe(false);
  } finally {
    worktreeStore._setStoreForTests(null);
    await rm(root, { recursive: true, force: true });
  }
});
