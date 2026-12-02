import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { addGlobalDispatchedTaskTab, setActiveGlobalTabId } from '../globalTabs';
import { parseDispatchedTaskTabState } from '../dispatchedTaskTabState';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { requestRightSidebarVisibility } from './sidebarCommands';

/** Open or focus the original task without replacing the main conversation. */
export async function openDispatchedTaskTab(sessionId: string, deviceId?: string | null): Promise<void> {
  const owner = getDataOwnerGeneration();
  const remote = deviceId && deviceId !== 'local' && deviceId !== getCurrentAuthDeviceId() ? deviceId : null;
  const target = parseDispatchedTaskTabState({ sessionId, deviceId: remote });
  if (!target) throw new Error('INVALID_PARAMS');
  const route = await routeSidebarCommand({
    type: 'open-dispatched-task',
    ...target,
    ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
  });
  if (!isDataOwnerGenerationCurrent(owner) || route === 'routed') return;
  if (route !== 'attached') throw new Error('HOST_NOT_READY');
  const tab = addGlobalDispatchedTaskTab(target);
  if (!tab) throw new Error('RIGHT_SIDEBAR_TOO_MANY_TABS');
  if (isTabPoppedOut(tab.id)) {
    await window.electronAPI.sidebarTabWindow.focus(tab.id);
    return;
  }
  setActiveGlobalTabId(tab.id);
  requestRightSidebarVisibility('open');
}
