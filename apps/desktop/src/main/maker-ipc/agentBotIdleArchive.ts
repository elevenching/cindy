import type { AgentBotActivityItem } from '../../shared/agentBotActivities.js';
import type { AgentBotInputTarget } from '../../shared/buddyParallelDm.js';

export const AGENT_BOT_IDLE_ARCHIVE_MS = 24 * 60 * 60 * 1000;

export function canReviewIdleGoal(item: AgentBotActivityItem, cutoff: number,
  request: { id: string; target: AgentBotInputTarget } | undefined) {
  if (!request || request.target.retainAfterReport || request.target.keepOpen || request.target.pendingControl || request.target.afterDelivery === 'closeout'
    || item.archivedAt !== undefined || item.updatedAt > cutoff || item.state === 'running'
    || item.followUp && ['waiting', 'paused', 'unconfirmed'].includes(item.followUp.state)
    || item.closeout?.phase === 'completed' && item.closeout.goalStatus === 'incomplete') return false;
  if (request.target.afterDelivery !== 'deliver') return true;
  const loop = item.goalLoop;
  return !request.target.afterDeliveryPending && (request.target.followUp?.execution?.at ?? 0) <= cutoff
    && item.state === 'completed' && loop?.requirement === 'deliver'
    && loop.sourceInputId === request.id && loop.state === 'satisfied' && loop.updatedAt <= cutoff;
}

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
