import {
  type BuddyHandoffRulesRequest,
  type BuddyHandoffRulesSnapshot,
} from '../../shared/appPreferenceControl';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';

let owner: DataOwnerPushStamp | null = null;
let snapshot: BuddyHandoffRulesSnapshot | null = null;
let sequence = 0;
let stopObserving: (() => void) | undefined;
const subscribers = new Set<() => void>();

function publish(next: BuddyHandoffRulesSnapshot | null): void {
  snapshot = next;
  subscribers.forEach(listener => listener());
}

async function invokeRules(request: BuddyHandoffRulesRequest): Promise<BuddyHandoffRulesSnapshot> {
  const current = owner;
  const api = window.electronAPI?.appPreferenceControl;
  if (!current?.dataOwnerId || !api?.buddyHandoffRules) throw new Error('BUDDY_HANDOFF_RULES_UNAVAILABLE');
  const ticket = ++sequence;
  const result = await api.buddyHandoffRules(current, request);
  if (owner !== current) throw new Error('OWNER_CHANGED');
  if (ticket === sequence) publish(result);
  return result;
}

export async function refreshBuddyHandoffRules(): Promise<BuddyHandoffRulesSnapshot> {
  return invokeRules({ operation: 'read' });
}

export function setBuddyHandoffRulesOwner(ownerId: string | null, ownerGeneration: number): void {
  if (owner?.dataOwnerId === ownerId && owner.ownerGeneration === ownerGeneration) return;
  stopObserving?.();
  stopObserving = undefined;
  const current = { dataOwnerId: ownerId, ownerGeneration };
  owner = current;
  publish(null);
  const bridge = window.electronAPI?.appPreferenceControl;
  if (!ownerId || !bridge?.buddyHandoffRules) return;
  stopObserving = bridge.onSettingsChanged?.(({ section, ownerStamp }) => {
    if (
      owner === current
      && (section === 'buddy-handoff-rules' || section === 'teammate-handoff-rules' || section === 'personalization')
      && ownerStamp.dataOwnerId === ownerId
      && ownerStamp.ownerGeneration === ownerGeneration
    ) {
      void refreshBuddyHandoffRules().catch(() => {});
    }
  });
  void refreshBuddyHandoffRules().catch(() => {});
}

export function getBuddyHandoffRulesSnapshot(): BuddyHandoffRulesSnapshot | null {
  return snapshot;
}

export async function setBuddyHandoffRules(value: string, revision: string): Promise<void> {
  await invokeRules({ operation: 'save', value, revision });
}

export async function resetBuddyHandoffRules(revision: string): Promise<void> {
  await invokeRules({ operation: 'reset', revision });
}

export function subscribeBuddyHandoffRules(listener: () => void): () => void {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
