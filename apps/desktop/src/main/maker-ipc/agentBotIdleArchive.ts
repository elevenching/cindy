export const AGENT_BOT_IDLE_ARCHIVE_MS = 24 * 60 * 60 * 1000;

export function createAgentBotIdleArchiveScheduler<Owner>(ports: {
  now(): Date;
  owner(): Owner | null;
  sweep(owner: Owner, cutoff: number): Promise<boolean>;
  warn(): void;
}) {
  let running = false;
  return async () => {
    if (running) return;
    const owner = ports.owner();
    if (!owner) return;
    running = true;
    try {
      await ports.sweep(owner, ports.now().getTime() - AGENT_BOT_IDLE_ARCHIVE_MS);
    } catch {
      ports.warn();
    } finally {
      running = false;
    }
  };
}
