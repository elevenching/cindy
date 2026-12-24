import { expect, it, vi } from 'vitest';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities.js';
import { canReviewIdleGoal, AGENT_BOT_IDLE_ARCHIVE_MS, createAgentBotIdleArchiveScheduler } from '../agentBotIdleArchive.js';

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

it('requires a verified delivery and a full idle day since both publication and the latest activity', () => {
  const request = { id: 'turn', target: { rootId: 'goal', state: 'completed' as const, afterDelivery: 'deliver' as const } };
  const goalLoop = { rootId: 'goal', sourceInputId: 'turn', requirement: 'deliver' as const, state: 'satisfied' as const,
    phase: 'satisfied', attempts: 1, closeoutAttempts: 0, retryAttempts: 0, updatedAt: 300 };
  const item: AgentBotActivityItem = { rootId: 'goal', title: '检查', state: 'completed', updatedAt: 100, sessionId: null,
    projects: [], canSupplement: true, goalLoop };
  expect(canReviewIdleGoal(item, 299, request)).toBe(false);
  expect(canReviewIdleGoal(item, 300, request)).toBe(true);
  expect(canReviewIdleGoal({ ...item, updatedAt: 301 }, 300, request)).toBe(false);
  expect(canReviewIdleGoal({ ...item, updatedAt: 301 }, 301, request)).toBe(true);
  expect(canReviewIdleGoal(item, 400, { ...request, id: 'next' })).toBe(false);
  const continued = { ...request, target: { ...request.target, followUp: { state: 'met' as const, revision: 1,
    permission: 'ask', execution: { sessionId: 'session', inputId: 'follow-up', at: 500 } } } };
  expect(canReviewIdleGoal(item, 499, continued)).toBe(false);
  expect(canReviewIdleGoal(item, 500, continued)).toBe(true);
  expect(canReviewIdleGoal({ ...item, goalLoop: undefined }, 400, request)).toBe(false);
  expect(canReviewIdleGoal(item, 400, { ...request, target: { ...request.target, afterDeliveryPending: true } })).toBe(false);
  expect(canReviewIdleGoal(item, 400, { ...request, target: { ...request.target, afterDelivery: undefined, keepOpen: true } })).toBe(false);
  expect(canReviewIdleGoal(item, 400, { ...request, target: { ...request.target, afterDelivery: 'closeout' } })).toBe(false);
  for (const state of ['waiting_delivery', 'deciding', 'waiting_user', 'cancelled'] as const) {
    expect(canReviewIdleGoal({ ...item, goalLoop: { ...goalLoop, state } }, 400, request)).toBe(false);
  }
  for (const state of ['running', 'waiting', 'failed', 'reviewing'] as const) {
    expect(canReviewIdleGoal({ ...item, state }, 400, request)).toBe(false);
  }
  for (const state of ['paused', 'waiting', 'unconfirmed'] as const) {
    expect(canReviewIdleGoal({ ...item, followUp: { anchor: request.id, revision: 1, state } }, 400, request)).toBe(false);
  }
});
