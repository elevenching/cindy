import { useEffect, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { getUserPromptSnapshot, refreshUserPrompt, setUserPrompt, subscribeUserPrompt } from '@/lib/userPromptStore';

export function useUserPrompt() {
  const snapshot = useSyncExternalStore(subscribeUserPrompt, getUserPromptSnapshot);
  useEffect(() => {
    // Retry a read if the owner was settling when this window first attached.
    void refreshUserPrompt().catch(() => {});
    return window.electronAPI?.appPreferenceControl?.onSettingsChanged?.(({ section, ownerStamp }) => {
      if (section === 'personalization' && isDataOwnerPushStampCurrent(ownerStamp)) {
        void refreshUserPrompt().catch(() => {});
      }
    });
  }, []);
  const owner = getDataOwnerGeneration();
  return {
    value: snapshot?.value ?? '',
    revision: snapshot?.revision ?? null,
    ownerKey: `${owner.dataOwnerId}:${owner.generation}`,
    setValue: setUserPrompt,
  };
}
