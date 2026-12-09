export const AGENT_BOT_IDLE_ARCHIVE_MS = 36 * 60 * 60 * 1000;

export function agentBotArchiveNight(now: Date): string | undefined {
  const hour = now.getHours();
  if (hour < 2 || hour >= 5) return;
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('-');
}

export function createAgentBotIdleArchiveScheduler<Owner>(ports: {
  now(): Date;
  owner(): Owner | null;
  sweep(owner: Owner, cutoff: number): Promise<boolean>;
  warn(): void;
}) {
  let running = false;
  let lastOwner: Owner | null = null;
  let lastNight: string | undefined;
  return async () => {
    const now = ports.now();
    const night = agentBotArchiveNight(now);
    if (!night || running) return;
    const owner = ports.owner();
    if (!owner || (owner === lastOwner && night === lastNight)) return;
    running = true;
    try {
      if (await ports.sweep(owner, now.getTime() - AGENT_BOT_IDLE_ARCHIVE_MS)) {
        lastOwner = owner;
        lastNight = night;
      }
    } catch {
      ports.warn();
    } finally {
      running = false;
    }
  };
}
