import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { gitExec } from '../../worktree/gitExec.js';
import { observeProjectDelivery } from '../agentBotProjectFacts.js';

it('observes task integration and Git tracking independently, without operating on the remote or requiring Git for every goal', async () => {
  const baseRepo = await mkdtemp(join(tmpdir(), 'goal-observation-'));
  try {
    const path = join(baseRepo, 'tree');
    const tree = { sessionId: 'session', baseRepo, path, name: 'demo', branch: 'cindy/demo', sourceBranch: 'dev', createdAt: '2026-01-01' };
    const git = (...args: string[]) => gitExec(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', ...args], baseRepo);
    expect(await observeProjectDelivery(undefined)).toBeUndefined();
    expect(await observeProjectDelivery(tree)).toBeUndefined();
    await git('init', '-b', 'dev');
    await git('commit', '--allow-empty', '-m', 'seed');
    await git('init', '--bare', 'upstream.git');
    await git('remote', 'add', 'origin', join(baseRepo, 'upstream.git'));
    await git('push', '-u', 'origin', 'dev');
    await git('worktree', 'add', '-b', tree.branch, path);
    await writeFile(join(path, 'example.txt'), 'implemented');
    await git('-C', path, 'add', 'example.txt');
    await git('-C', path, 'commit', '-m', 'change');
    const local = await observeProjectDelivery(tree);
    expect(local?.integrated).toBe(false);
    expect(local?.targetCommit).toBe(local?.trackingCommit);
    await git('merge', '--ff-only', tree.branch);
    const integrated = await observeProjectDelivery(tree);
    expect(integrated?.integrated).toBe(true);
    expect(integrated?.trackingCommit).not.toBe(integrated?.targetCommit);
    await git('push', 'origin', 'dev');
    expect(await observeProjectDelivery(tree)).toMatchObject({ integrated: true, trackingCommit: local!.taskCommit });
  } finally {
    await rm(baseRepo, { recursive: true, force: true });
  }
});
