/** Unit tier. Drive the production closeout receipt state machine with in-memory
 * delivery ports and use a disposable Git checkout to exercise resource proofs. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AgentBotActivityCloseout, AgentBotCloseoutItem } from '../../../shared/agentBotActivities.js';
import { AgentBotCloseoutBlocked, finishAgentBotActivity, hasExternalCloseoutSend, keepCloseoutWorktree, verifyCloseoutRecycle } from '../agentBotActivityCloseout.js';
import { hasSendToSessionLock, withSendToSessionLock } from '../sendToSessionLock.js';
import { gitExec } from '../../worktree/gitExec.js';
import type { WorktreeMeta } from '../../worktree/types.js';
import type { WorktreeRecycleRecord } from '../../worktree/recycleJournal.js';

const activity = { updatedAt: 10, inputRevision: '1:1' };

it('keeps an empty activity visible until the original closeout result is confirmed', async () => {
  const receipts: AgentBotActivityCloseout[] = [];
  const persist = async (receipt: AgentBotActivityCloseout) => { receipts.push(receipt); };
  const publish = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const ports = { persist, inspect: async () => [], publish };
  expect(await finishAgentBotActivity(activity, undefined, ports)).toBe('pending');
  expect(receipts.map(row => row.phase)).toEqual(['working', 'ready', 'ready']);
  expect(receipts.at(-1)?.failure).toBe('publication');
  expect(await finishAgentBotActivity(activity, receipts.at(-1), ports)).toBe('ok');
  expect(receipts.at(-1)?.phase).toBe('completed');
  expect(new Set(receipts.map(row => row.id)).size).toBe(1);
  expect(await finishAgentBotActivity(activity, receipts.at(-1), ports)).toBe('ok');
  expect(publish).toHaveBeenCalledTimes(2);
});

it('recognizes an external send lock, but ignores the route lock acquired by closeout itself', async () => {
  let release!: () => void;
  let acquired!: () => void;
  const active = new Promise<void>(resolve => { acquired = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const running = withSendToSessionLock('lane', async () => {
    expect(hasSendToSessionLock('lane')).toBe(true);
    expect(hasExternalCloseoutSend('lane')).toBe(false);
    acquired();
    await held;
  });
  await active;
  try {
    expect(hasExternalCloseoutSend('lane')).toBe(true);
  } finally {
    release();
    await running;
  }
});

it('persists an inspection blocker and an archive failure without replacing the publication receipt', async () => {
  const receipts: AgentBotActivityCloseout[] = [];
  const persist = async (value: AgentBotActivityCloseout) => { receipts.push(value); };
  const publish = vi.fn(async () => true);
  expect(await finishAgentBotActivity(activity, undefined, {
    persist, publish, inspect: async () => { throw new AgentBotCloseoutBlocked('busy'); },
  })).toBe('pending');
  expect(receipts.at(-1)).toMatchObject({ phase: 'pending', failure: 'busy' });
  expect(publish).not.toHaveBeenCalled();
  expect(await finishAgentBotActivity(activity, receipts.at(-1), {
    inspect: async () => [], publish,
    persist: async value => {
      if (value.phase === 'completed') throw new Error('Unconfirmed archive write');
      await persist(value);
    },
    persistFailure: persist,
  })).toBe('pending');
  expect(receipts.at(-1)).toMatchObject({ phase: 'ready', failure: 'archiving' });
  expect(publish).toHaveBeenCalledOnce();
  expect(receipts.at(-1)?.id).toBe(receipts[0]?.id);
});

it('records specific occupied resources and starts a fresh receipt after a supplement at the same timestamp', async () => {
  const receipts: AgentBotActivityCloseout[] = [];
  const blocked: AgentBotCloseoutItem = { sessionId: 'run', title: 'Demo', state: 'pending', reason: 'busy' };
  const inspect = vi.fn().mockResolvedValueOnce([blocked]).mockResolvedValueOnce([{ ...blocked, state: 'recycled', reason: undefined }]);
  const publish = vi.fn(async () => true);
  const ports = { persist: async (item: AgentBotActivityCloseout) => { receipts.push(item); }, inspect, publish };
  expect(await finishAgentBotActivity(activity, undefined, ports)).toBe('pending');
  const previous = receipts.at(-1)!;
  expect(previous).toMatchObject({ phase: 'pending', items: [blocked] });
  expect(publish).not.toHaveBeenCalled();
  expect(await finishAgentBotActivity({ ...activity, inputRevision: '2:2' }, previous, ports)).toBe('ok');
  expect(receipts.at(-1)?.id).not.toBe(previous.id);
  expect(receipts.at(-1)?.items).toMatchObject([{ state: 'recycled' }]);
});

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
    expect(await keepCloseoutWorktree(meta, [])).toBeUndefined();
    expect(await keepCloseoutWorktree(meta, [join(path, 'report')])).toBe('files');
    await writeFile(join(path, 'changes'), 'owned user content');
    expect(await keepCloseoutWorktree(meta, [])).toBe('files');
    await gitExec(['add', 'changes'], path);
    await commit('-m', 'unintegrated');
    expect(await keepCloseoutWorktree(meta, [])).toBe('unverified');
    await gitExec(['merge', '--ff-only', meta.branch], baseRepo);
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
