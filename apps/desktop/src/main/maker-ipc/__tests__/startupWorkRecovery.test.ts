import { expect, it, vi } from 'vitest';
import { createStartupWorkRecovery, type StartupWork } from '../startupWorkRecovery';

function work(id: string, decide: StartupWork['decide']): StartupWork {
  return { id, title: id, project: null, progress: null, group: null, interruptedAt: 1, decide };
}

it('never dispatches on list and retries only the unresolved choices', async () => {
  const resumed = vi.fn(async () => {});
  const paused = vi.fn(async () => {});
  const retry = vi.fn<StartupWork['decide']>().mockRejectedValueOnce(new Error('temporary')).mockResolvedValueOnce();
  const recovery = createStartupWorkRecovery(() => 'owner', async () => [work('a', resumed), work('b', paused), work('c', retry)]);
  const batch = await recovery.read();
  expect(batch.candidates.map(candidate => candidate.id)).toEqual(['a', 'b', 'c']);
  expect(batch.candidates[0]).not.toHaveProperty('decide');
  expect(resumed).not.toHaveBeenCalled();

  await expect(recovery.decide(batch.id, ['a', 'c'])).resolves.toEqual(['c']);
  expect(resumed).toHaveBeenCalledExactlyOnceWith(true);
  expect(paused).toHaveBeenCalledExactlyOnceWith(false);
  expect((await recovery.read()).candidates.map(candidate => candidate.id)).toEqual(['c']);
  await expect(recovery.decide(batch.id, ['c'])).resolves.toEqual([]);
  expect(retry.mock.calls).toEqual([[true], [true]]);
  expect(resumed).toHaveBeenCalledTimes(1);
});

it('rejects concurrent, forged and old-owner choices', async () => {
  let owner = 'one';
  let finishFirst!: () => void;
  const first = vi.fn(() => new Promise<void>(resolve => { finishFirst = resolve; }));
  const second = vi.fn(async () => {});
  const recovery = createStartupWorkRecovery(() => owner, async () => [work('a', first), work('b', second)]);
  const batch = await recovery.read();
  await expect(recovery.decide(batch.id, ['foreign'])).rejects.toThrow('Unknown');
  const result = recovery.decide(batch.id, ['a', 'b']);
  const stale = expect(result).rejects.toThrow('owner changed');
  await Promise.resolve();
  await expect(recovery.decide(batch.id, [])).rejects.toThrow('no longer current');
  owner = 'two';
  finishFirst();
  await stale;
  expect(second).not.toHaveBeenCalled();
  await expect(recovery.decide(batch.id, [])).rejects.toThrow('no longer current');
  expect((await recovery.read()).id).not.toBe(batch.id);
});
