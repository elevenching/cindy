import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { hasAgentBotTemporary, hasAgentBotTemporaryContents, recycleAgentBotTemporary, withAgentBotTemporaryAssignment } from '../agentBotActivityTemporary.js';
import { finishAgentBotActivity, reconcileAgentBotCloseoutTemporaries } from '../agentBotActivityCloseout.js';
import type { AgentBotActivityCloseout, AgentBotCloseoutItem } from '../../../shared/agentBotActivities.js';

const scope = { parentSessionId: 'canonical', rootId: 'original-activity', sessionId: 'execution' };

it('preserves registered temporary contents of protected retained executions', async () => {
  const item = { sessionId: scope.sessionId, title: 'execution' };
  const retained = { ...item, state: 'retained', reason: 'protected' } as const;
  const result = await reconcileAgentBotCloseoutTemporaries([retained, { ...item, resource: 'temporary', state: 'pending' }],
    [scope.sessionId], async () => { throw new Error('Protected files must not be recycled'); });
  expect(result).toEqual([retained, { ...retained, resource: 'temporary' }]);
});

it('registers normal and continued assignments, reclaims only disposable output, and publishes the scoped result', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'bot-temporary-closeout-'));
  const owner = { root: join(fixture, 'host-owned'), registryRoot: join(fixture, 'registry'), assertCurrent() {} };
  try {
    expect(await hasAgentBotTemporary(owner, scope)).toBe(false);
    const deliverable = join(fixture, 'final-report.txt');
    await writeFile(deliverable, 'published report');
    const first = await withAgentBotTemporaryAssignment(owner, scope, 'dispatch-1', 'Run checks');
    expect(first.message).toContain(first.path);
    expect(await hasAgentBotTemporaryContents(owner, scope)).toBe(false);
    await mkdir(join(first.path, 'generated'));
    await writeFile(join(first.path, 'generated', 'intermediate.bin'), 'unused build data');
    expect(await hasAgentBotTemporaryContents(owner, scope)).toBe(true);
    const replay = await withAgentBotTemporaryAssignment(owner, scope, 'dispatch-1', 'Run checks');
    expect(replay).toEqual(first);

    const second = await withAgentBotTemporaryAssignment(owner, scope, 'continue-1', 'Finish checks');
    await writeFile(join(second.path, 'proof.json'), 'verification evidence');
    const unknown = join(dirname(first.path), 'unregistered');
    await mkdir(unknown);
    await writeFile(join(unknown, 'keep.txt'), 'unknown origin');
    const other = { ...scope, rootId: 'another-activity' };
    const unrelated = await withAgentBotTemporaryAssignment(owner, other, 'dispatch-1', 'Unrelated work');
    await writeFile(join(unrelated.path, 'shared.txt'), 'other activity');

    const receipts: AgentBotActivityCloseout[] = [];
    expect(await finishAgentBotActivity({ updatedAt: 10, inputRevision: '1:1' }, undefined, {
      persist: async receipt => { receipts.push(receipt); },
      inspect: async () => {
        const result = await recycleAgentBotTemporary(owner, scope, [deliverable, 'Evidence: proof.json']);
        expect(result).toContain('removed');
        expect(result).toContain('retained');
        return result.map((state): AgentBotCloseoutItem => ({
          sessionId: scope.sessionId, title: 'Temporary files', resource: 'temporary',
          state: state === 'removed' ? 'recycled' : state,
        }));
      },
      publish: async receipt => {
        expect(receipt.phase).toBe('ready');
        await expect(lstat(first.path)).rejects.toMatchObject({ code: 'ENOENT' });
        return true;
      },
    })).toBe('ok');
    expect(receipts.at(-1)?.phase).toBe('completed');
    expect(await readFile(deliverable, 'utf8')).toBe('published report');
    expect(await readFile(join(second.path, 'proof.json'), 'utf8')).toBe('verification evidence');
    expect(await readFile(join(unknown, 'keep.txt'), 'utf8')).toBe('unknown origin');
    expect(await readFile(join(unrelated.path, 'shared.txt'), 'utf8')).toBe('other activity');
  } finally {
    await rm(fixture, { force: true, recursive: true });
  }
});

it('reads back a prior move before retrying and preserves a replacement or occupied directory', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'bot-temporary-retry-'));
  const owner = { root: join(fixture, 'host-owned'), registryRoot: join(fixture, 'registry'), assertCurrent() {}, isBusy: () => busy };
  let busy = true;
  try {
    const original = await withAgentBotTemporaryAssignment(owner, scope, 'dispatch', 'Run checks');
    await writeFile(join(original.path, 'discard.txt'), 'disposable');
    expect(await recycleAgentBotTemporary(owner, scope, [])).toEqual(['pending']);
    expect(await readFile(join(original.path, 'discard.txt'), 'utf8')).toBe('disposable');
    busy = false;
    await rename(original.path, original.path + '.recycling');
    expect(await recycleAgentBotTemporary(owner, scope, [])).toEqual(['removed']);
    await expect(lstat(original.path + '.recycling')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(dirname(original.path))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(join(owner.registryRoot, basename(dirname(original.path))))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await hasAgentBotTemporary(owner, scope)).toBe(false);
    expect(await recycleAgentBotTemporary(owner, scope, [])).toEqual([]);

    const next = await withAgentBotTemporaryAssignment(owner, scope, 'next-input', 'Run again');
    const outside = join(fixture, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'important.txt'), 'user data');
    await rename(next.path, next.path + '.replacement');
    await symlink(outside, next.path, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await recycleAgentBotTemporary(owner, scope, [])).toContain('retained');
    expect(await readFile(join(outside, 'important.txt'), 'utf8')).toBe('user data');
    expect((await lstat(next.path)).isSymbolicLink()).toBe(true);
  } finally {
    await rm(fixture, { force: true, recursive: true });
  }
});


it('prunes registered leftovers after the system has already removed the disposable directory', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'bot-temporary-evicted-'));
  const owner = { root: join(fixture, 'host-owned'), registryRoot: join(fixture, 'registry'), assertCurrent() {} };
  try {
    const original = await withAgentBotTemporaryAssignment(owner, scope, 'dispatch', 'Initial assignment');
    await rm(dirname(original.path), { recursive: true });
    expect(await hasAgentBotTemporary(owner, scope)).toBe(true);
    const items = await reconcileAgentBotCloseoutTemporaries([], [scope.sessionId], async id =>
      (await recycleAgentBotTemporary(owner, { ...scope, sessionId: id }, [])).map(result => ({
        sessionId: id, title: 'Temporary', resource: 'temporary', state: result === 'removed' ? 'recycled' : result,
      })));
    expect(items).toEqual([{ sessionId: scope.sessionId, title: 'Temporary', resource: 'temporary', state: 'recycled' }]);
    expect(await hasAgentBotTemporary(owner, scope)).toBe(false);
  } finally {
    await rm(fixture, { force: true, recursive: true });
  }
});
