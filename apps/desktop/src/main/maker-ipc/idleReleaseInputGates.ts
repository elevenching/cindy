import type { AgentInputCoordinator } from './agent-input-coordinator.js';

export type IdleReleaseInputCoordinator = Pick<
  AgentInputCoordinator,
  | 'ensureQueueRestored'
  | 'isQueueRestored'
  | 'hasPendingQueuedWork'
  | 'hasQueuedItemWhere'
  | 'isAutoResumePending'
  | 'hasQueuedAutoResume'
  | 'getAutoResumeAttemptToken'
>;

export type CloseoutInputCoordinator = IdleReleaseInputCoordinator & Pick<
  AgentInputCoordinator,
  'getAcceptedInputProvenance'
>;

function isOwnCloseoutInput(
  item: { clientId: string; retrySourceClientId?: string; supersedesUserClientId?: string },
  ownInput: string,
): boolean {
  return (item.retrySourceClientId ?? item.supersedesUserClientId ?? item.clientId) === ownInput;
}

export async function hasPendingIdleReleaseInput(
  inputCoordinator: IdleReleaseInputCoordinator,
  sessionId: string,
): Promise<boolean> {
  await inputCoordinator.ensureQueueRestored(sessionId).catch(() => undefined);
  if (!inputCoordinator.isQueueRestored(sessionId)) return true;
  return (
    inputCoordinator.hasPendingQueuedWork(sessionId) ||
    inputCoordinator.hasQueuedItemWhere(sessionId, () => true, { includeRecovery: true })
  );
}

export function hasIdleReleaseQueuedWork(inputCoordinator: IdleReleaseInputCoordinator, id: string): boolean {
  return inputCoordinator.hasPendingQueuedWork(id)
      || inputCoordinator.hasQueuedItemWhere(id, () => true, { includeRecovery: true })
      || inputCoordinator.isAutoResumePending(id)
      || inputCoordinator.hasQueuedAutoResume(id)
      || inputCoordinator.getAutoResumeAttemptToken(id) !== null;
}

export function hasCloseoutExternalQueuedWork(
  inputCoordinator: CloseoutInputCoordinator,
  id: string,
  ownInput?: string,
): boolean {
  if (ownInput === undefined) return hasIdleReleaseQueuedWork(inputCoordinator, id);
  const active = inputCoordinator.getAcceptedInputProvenance(id);
  const ownTurn = active !== null && isOwnCloseoutInput(active, ownInput);
  if (!ownTurn) return hasIdleReleaseQueuedWork(inputCoordinator, id);
  return inputCoordinator.hasPendingQueuedWork(id)
    || inputCoordinator.hasQueuedItemWhere(id, item => !isOwnCloseoutInput(item, ownInput), { includeRecovery: true })
    || inputCoordinator.isAutoResumePending(id)
    || (!active.autoResume && (
      inputCoordinator.hasQueuedAutoResume(id)
      || inputCoordinator.getAutoResumeAttemptToken(id) !== null
    ));
}

export function hasScheduledIdleReleaseAutoResume(
  coordinator: IdleReleaseInputCoordinator,
  sessionId: string,
): boolean {
  return (
    coordinator.isAutoResumePending(sessionId) ||
    coordinator.getAutoResumeAttemptToken(sessionId) !== null ||
    coordinator.hasQueuedAutoResume(sessionId)
  );
}
