import { expect, it, vi } from 'vitest';
import { AGENT_BOT_IDLE_ARCHIVE_MS, createAgentBotIdleArchiveScheduler } from '../agentBotIdleArchive.js';

it('rechecks idle activity at any hour with a fresh 24-hour cutoff', async () => {
  let now = new Date(2026, 11, 9, 16, 59);
  let owner: string | null = null;
  const sweep = vi.fn().mockResolvedValue(true);
  const tick = createAgentBotIdleArchiveScheduler({ now: () => now, owner: () => owner, sweep, warn: vi.fn() });
  await tick();
  expect(sweep).not.toHaveBeenCalled();
  expect(AGENT_BOT_IDLE_ARCHIVE_MS).toBe(24 * 60 * 60 * 1000);
  owner = 'one';
  await tick();
  expect(sweep).toHaveBeenLastCalledWith('one', new Date(2026, 11, 8, 16, 59).getTime());
  now = new Date(2026, 11, 9, 17, 14);
  await tick();
  expect(sweep).toHaveBeenLastCalledWith('one', new Date(2026, 11, 8, 17, 14).getTime());
});

it('does not overlap a running archive sweep', async () => {
  let finish!: (value: boolean) => void;
  const sweep = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
  const tick = createAgentBotIdleArchiveScheduler({ now: () => new Date(), owner: () => 'one', sweep, warn: vi.fn() });
  const running = tick();
  await tick();
  expect(sweep).toHaveBeenCalledTimes(1);
  finish(true);
  await running;
});
