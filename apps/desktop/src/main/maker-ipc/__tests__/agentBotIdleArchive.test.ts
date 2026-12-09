import { expect, it, vi } from 'vitest';
import { AGENT_BOT_IDLE_ARCHIVE_MS, createAgentBotIdleArchiveScheduler } from '../agentBotIdleArchive.js';

it('runs during local night, retries when unavailable and sweeps once per owner and night', async () => {
  let now = new Date(2026, 11, 9, 1, 59);
  let owner = 'one';
  const sweep = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const tick = createAgentBotIdleArchiveScheduler({ now: () => now, owner: () => owner, sweep, warn: vi.fn() });
  await tick();
  expect(sweep).not.toHaveBeenCalled();
  now = new Date(2026, 11, 9, 2, 0);
  await tick();
  await tick();
  await tick();
  expect(sweep).toHaveBeenCalledTimes(2);
  expect(sweep).toHaveBeenLastCalledWith('one', now.getTime() - AGENT_BOT_IDLE_ARCHIVE_MS);
  owner = 'two';
  await tick();
  expect(sweep).toHaveBeenCalledTimes(3);
  now = new Date(2026, 11, 9, 5, 0);
  await tick();
  expect(sweep).toHaveBeenCalledTimes(3);
});
