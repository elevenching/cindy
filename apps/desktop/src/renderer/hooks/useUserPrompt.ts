import { useEffect, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getUserPromptSnapshot, hydrateUserPrompt, setUserPrompt, subscribeUserPrompt } from '@/lib/userPromptStore';

export function useUserPrompt() {
  const snapshot = useSyncExternalStore(subscribeUserPrompt, getUserPromptSnapshot);
  useEffect(() => {
    // Retry migration if this window first attached while the owner was settling.
    void hydrateUserPrompt().catch(() => {});
  }, []);
  const owner = getDataOwnerGeneration();
  return {
    value: snapshot?.value ?? '',
    revision: snapshot?.revision ?? null,
    ownerKey: `${owner.dataOwnerId}:${owner.generation}`,
    setValue: setUserPrompt,
  };
}
