import { useEffect, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  getBuddyHandoffRulesSnapshot,
  refreshBuddyHandoffRules,
  resetBuddyHandoffRules,
  setBuddyHandoffRules,
  subscribeBuddyHandoffRules,
} from '@/lib/buddyHandoffRulesStore';

export function useBuddyHandoffRules() {
  const snapshot = useSyncExternalStore(subscribeBuddyHandoffRules, getBuddyHandoffRulesSnapshot);
  useEffect(() => {
    void refreshBuddyHandoffRules().catch(() => {});
  }, []);
  const owner = getDataOwnerGeneration();
  const value = snapshot?.value ?? '';
  return {
    value,
    customized: Boolean(value.trim()),
    revision: snapshot?.revision ?? null,
    syncScope: snapshot?.syncScope ?? 'account-local',
    synced: snapshot?.synced ?? false,
    ownerKey: `${owner.dataOwnerId}:${owner.generation}`,
    setValue: setBuddyHandoffRules,
    resetValue: resetBuddyHandoffRules,
  };
}
