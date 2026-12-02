import { parseSessionPrUrl, prStatusKey } from '@cindy/maker-shared';
import type { Schedule } from '@cindy/maker-scheduler';
import { schedulePrTriggers } from '@cindy/maker-scheduler/pr-trigger';

export type PrFollowStatus = 'active' | 'paused' | 'stopped' | 'linked' | 'unknown';

type PrFollowSchedule = Pick<Schedule,
  'status' | 'expireAt' | 'prTrigger' | 'preRunHook' | 'recurring' | 'manual' | 'webhookTrigger'>;

function followKeys(schedule: PrFollowSchedule): string[] {
  return schedulePrTriggers(schedule).flatMap(rule => {
    const pr = typeof rule?.url === 'string' && parseSessionPrUrl(rule.url);
    return pr ? [prStatusKey(pr)] : [];
  });
}

function stopped(schedule: PrFollowSchedule, now: number): boolean {
  return schedule.status === 'expired' || (typeof schedule.expireAt === 'number' && schedule.expireAt <= now);
}

export function activePrFollowKeys(schedule: PrFollowSchedule, now = Date.now()): readonly string[] {
  return schedule.status === 'active' && !stopped(schedule, now) ? followKeys(schedule) : [];
}

export function prFollowStatusesForSession(
  sessionId: string,
  schedules: readonly Pick<Schedule, keyof PrFollowSchedule | 'targetSessionId'>[],
  now = Date.now(),
): ReadonlyMap<string, PrFollowStatus> {
  const result = new Map<string, PrFollowStatus>();
  for (const schedule of schedules) {
    if (schedule?.targetSessionId !== sessionId) continue;
    const state = stopped(schedule, now) ? 'stopped'
      : schedule.status === 'active' || schedule.status === 'paused' ? schedule.status : 'unknown';
    for (const key of followKeys(schedule)) {
      const previous = result.get(key);
      if (!previous || previous === 'unknown' || state === 'active'
        || (previous === 'stopped' && state === 'paused')) result.set(key, state);
    }
  }
  return result;
}
