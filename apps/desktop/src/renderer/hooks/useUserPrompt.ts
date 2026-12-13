import { useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  getUserPromptSnapshot,
  hydrateUserPrompt,
  refreshUserPrompt,
  setUserPrompt,
  subscribeUserPrompt,
} from '@/lib/userPromptStore';

export function useUserPrompt() {
  const snapshot = useSyncExternalStore(subscribeUserPrompt, getUserPromptSnapshot);
  useEffect(() => {
    void hydrateUserPrompt().catch(() => {});
  }, []);
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const setValue = useCallback(async (value: string, revision: string) => {
    if (!isDataOwnerGenerationCurrent(owner)) throw new Error('USER_PROMPT_OWNER_CHANGED');
    try {
      await setUserPrompt(value, revision);
    } catch (error) {
      if (!isDataOwnerGenerationCurrent(owner)) throw new Error('USER_PROMPT_OWNER_CHANGED');
      if (!(error instanceof Error && error.message.includes('Host settings: CONFLICT'))) throw error;
      await refreshUserPrompt().catch(() => {});
      throw new Error('USER_PROMPT_CONFLICT');
    }
  }, [owner]);
  return {
    value: snapshot?.value ?? '',
    revision: snapshot?.revision ?? null,
    ownerKey: `${owner.dataOwnerId}:${owner.generation}`,
    setValue,
  };
}
