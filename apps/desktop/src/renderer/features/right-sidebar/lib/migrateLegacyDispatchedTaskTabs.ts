import { useEffect } from 'react';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { parseDispatchedTaskTabState } from '../dispatchedTaskTabState';
import {
  consumeLegacyGlobalDispatchedTaskTab,
  hasLegacyGlobalDispatchedTabs,
  readLegacyGlobalDispatchedTaskTabs,
} from '../globalTabs';
import { addTab, ensureHydrated, getBucket } from '../store';
import { clearTabGroup, DEFAULT_TAB_GROUP, getTabGroup } from '../tabGroups';
import { resolveDispatchedTaskHost } from './openDispatchedTaskTab';

const log = createLogger('rightSidebar.migrateLegacyDispatchedTabs');
const inflightByOwner = new Map<string, Promise<void>>();

export async function migrateLegacyDispatchedTaskTabs(currentSessionId: string | null): Promise<void> {
  if (!hasLegacyGlobalDispatchedTabs()) return;
  const owner = getDataOwnerGeneration();
  const ownerKey = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  const pending = inflightByOwner.get(ownerKey);
  if (pending) {
    await pending;
    return;
  }

  const run = (async () => {
    const legacyTabs = readLegacyGlobalDispatchedTaskTabs();
    for (const legacy of legacyTabs) {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const state = parseDispatchedTaskTabState(legacy.state);
      if (!state) {
        consumeLegacyGlobalDispatchedTaskTab(legacy.id);
        continue;
      }
      const resolved = await resolveDispatchedTaskHost(
        {
          sessionId: state.sessionId,
          deviceId: state.deviceId,
          confirmed: true,
          allowFallback: false,
        },
        () => isDataOwnerGenerationCurrent(owner),
      );
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const targetHostSessionId = resolved.hostSessionId ?? currentSessionId;
      if (!targetHostSessionId) continue;

      try {
        await ensureHydrated(targetHostSessionId);
        if (!isDataOwnerGenerationCurrent(owner)) return;
        const duplicate = getBucket(targetHostSessionId).tabs.find((tab) => {
          if (tab.kind !== 'dispatched-task') return false;
          const existingState = parseDispatchedTaskTabState(tab.state);
          return (
            existingState?.sessionId === state.sessionId &&
            existingState.deviceId === state.deviceId
          );
        });
        if (!duplicate) {
          const legacyGroup = getTabGroup(legacy.id);
          await addTab(targetHostSessionId, 'dispatched-task', state, {
            activate: false,
            ...(legacyGroup !== DEFAULT_TAB_GROUP ? { groupId: legacyGroup } : {}),
          });
        }
        clearTabGroup(legacy.id);
        consumeLegacyGlobalDispatchedTaskTab(legacy.id);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('RIGHT_SIDEBAR_TOO_MANY_TABS')) {
          clearTabGroup(legacy.id);
          consumeLegacyGlobalDispatchedTaskTab(legacy.id);
          continue;
        }
        log.warn('migrate legacy dispatched task tab failed', {
          tabId: legacy.id,
          targetHostSessionId,
          err,
        });
      }
    }
  })();

  inflightByOwner.set(ownerKey, run);
  try {
    await run;
  } finally {
    if (inflightByOwner.get(ownerKey) === run) inflightByOwner.delete(ownerKey);
  }
}

export function useMigrateLegacyDispatchedTaskTabs(
  dataOwnerId: string | null,
  dataOwnerGeneration: number,
  currentSessionId: string | null,
): void {
  useEffect(() => {
    void migrateLegacyDispatchedTaskTabs(currentSessionId);
  }, [currentSessionId, dataOwnerGeneration, dataOwnerId]);
}
