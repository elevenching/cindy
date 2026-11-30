import { approvedGhostWorkspaceWebOrigin, workspaceWebGuestKey } from '../../shared/ghostWorkspaceWeb';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';
import { ghostInstallApprovalToken } from '../../shared/ghost';
import { type DataOwnerGeneration, getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { readInstalledGhostsSnapshot } from './useInstalledGhosts';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { addTab, ensureHydrated, getBucket, setActiveTab } from '@/features/right-sidebar/store';
import { effectivePluginView, getActiveGlobalTabId, requestRevealSessionTab, setActiveGlobalTabId, type PluginViewTabState } from '@/features/right-sidebar/globalTabs';
import { getTabGroup, setGroupActiveTabId } from '@/features/right-sidebar/tabGroups';
import { requestRightSidebarVisibility } from '@/features/right-sidebar/lib/sidebarCommands';

interface WorkbenchNavigation {
  owner: DataOwnerGeneration;
  instanceId: string;
  approval: string;
  sessionId: string;
  tabId: string;
  guestKey: string;
  url: string;
}

// One user gesture in this window. Kept until the selected guest can consume it,
// including when the sidebar was collapsed or the plugin tab has just been created.
let pending: WorkbenchNavigation | null = null;
const listeners = new Set<() => void>();
export function subscribeWorkbenchNavigation(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function takeWorkbenchNavigation(instanceId: string, sessionId: string, tabId: string, guestKey: string, pageUrl: string) {
  const request = pending;
  if (!request || request.instanceId !== instanceId || request.sessionId !== sessionId ||
      request.tabId !== tabId || request.guestKey !== guestKey) return null;
  pending = null;
  const ghost = readInstalledGhostsSnapshot().find(item => installedGhostStoragePart(item) === instanceId);
  if (!isDataOwnerGenerationCurrent(request.owner) || ghost?.manifest.id !== 'buildr-workspace' ||
      ghostInstallApprovalToken(ghost.approval) !== request.approval ||
      approvedGhostWorkspaceWebOrigin(ghost) !== new URL(pageUrl).origin ||
      new URL(request.url).origin !== new URL(pageUrl).origin) return null;
  return request.url;
}

const openingTabs = new Map<string, Promise<{ id: string }>>();
let lastGesture = 0;

export async function openWorkbenchTab(sessionId: string, target: { origin: string; path: string }): Promise<boolean> {
  const gesture = ++lastGesture;
  const owner = getDataOwnerGeneration();
  if (getSessionDeviceId(sessionId)) throw new Error('Workbench belongs to another device');
  const matches = readInstalledGhostsSnapshot().filter(ghost => ghost.manifest.id === 'buildr-workspace' &&
    approvedGhostWorkspaceWebOrigin(ghost) === target.origin);
  if (!matches.length) return false;
  if (matches.length !== 1) throw new Error('Ambiguous Buildr installation');
  const [ghost] = matches;
  const instanceId = installedGhostStoragePart(ghost);
  const approval = ghostInstallApprovalToken(ghost.approval);
  const [page] = await Promise.all([
    window.electronAPI.ghosts.resolveWorkspaceWeb(instanceId, sessionId),
    ensureHydrated(sessionId),
  ]);
  const guestKey = workspaceWebGuestKey(page, 'sidebar');
  if (!page || !guestKey || new URL(page.url).origin !== target.origin || !isDataOwnerGenerationCurrent(owner)) {
    throw new Error('Workbench unavailable in this session');
  }
  const existing = getBucket(sessionId).tabs.find(tab => {
    const state = tab.state as PluginViewTabState | null;
    return tab.kind === 'plugin-view' && state?.instanceId === instanceId && !state.resourceViewId &&
      effectivePluginView(state, ghost) === 'main';
  });
  if (gesture !== lastGesture) return true;
  const key = JSON.stringify([owner, sessionId, instanceId]);
  let opening = openingTabs.get(key);
  if (!existing && !opening) {
    opening = addTab(sessionId, 'plugin-view', { instanceId, view: 'main' }).finally(() => openingTabs.delete(key));
    openingTabs.set(key, opening);
  }
  const tab = opening ? await opening : existing!;
  if (!isDataOwnerGenerationCurrent(owner) || gesture !== lastGesture) return true;
  if (existing) await setActiveTab(sessionId, tab.id);
  if (!isDataOwnerGenerationCurrent(owner) || gesture !== lastGesture) return true;
  pending = { instanceId, sessionId, tabId: tab.id, owner, approval, guestKey, url: target.origin + target.path };
  const group = getTabGroup(tab.id);
  setGroupActiveTabId(group, sessionId, tab.id);
  const globalTab = getActiveGlobalTabId();
  if (globalTab && getTabGroup(globalTab) === group) setActiveGlobalTabId(null);
  requestRevealSessionTab(sessionId, tab.id);
  requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
  for (const notify of listeners) notify();
  return true;
}
