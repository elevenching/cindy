import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { inspectCloseoutWorktree, keepCloseoutWorktree, pruneCloseoutWorktreeRegistration, verifyCloseoutRecycle } from '../agentBotActivityCloseout.js';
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
    await writeFile(join(path, 'changes'), 'owned user content');
    expect(await inspectCloseoutWorktree(meta, [])).toMatchObject({ status: 'dirty_files', keepReason: 'files' });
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
