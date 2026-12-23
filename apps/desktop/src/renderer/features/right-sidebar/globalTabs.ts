import { beginSidebarSelection } from '@/features/right-sidebar/lib/sidebarSelection';
import { useSyncExternalStore } from 'react';

import { ghostPanelKind, type InstalledGhost } from '../../../shared/ghost';
import { paneEdgeRelativeToChat, type Layout } from '../../../shared/layoutTree';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import {
  clearGroupActiveTabId,
  clearTabGroup,
  getCurrentRightSidebarSessionId,
  getTabGroup,
  getTabGroupAssignments,
  setGroupActiveTabId,
  setTabGroup,
  type TabGroupId,
} from './tabGroups';
import type { TabState } from './types';
import { dispatchedTaskTabId, parseDispatchedTaskTabState } from './dispatchedTaskTabState';

const log = createLogger('rightSidebar.globalTabs');

const STORAGE_KEY_PREFIX = 'xdt:rightSidebarGlobalTabs:v1:';
const MAX_GLOBAL_TABS = 500;

export type PluginViewKind = 'panel' | 'main';

export interface PluginViewTabState {
  instanceId: string;
  resourceViewId?: string;
  resourceInput?: Record<string, unknown>;
  view?: PluginViewKind;
}

export function ghostHasDockedPanel(ghost: InstalledGhost): boolean {
  return ghost.manifest.panel !== undefined && ghost.manifest.panel.position !== 'tab';
}

export function effectivePluginView(
  state: PluginViewTabState | null | undefined,
  ghost: InstalledGhost | undefined,
): PluginViewKind {
  if (state?.view) return state.view;
  return ghost && ghostHasDockedPanel(ghost) ? 'panel' : 'main';
}

export function tabShowsPluginView(
  state: PluginViewTabState | null | undefined,
  ghost: InstalledGhost,
  requestedView: PluginViewKind = 'main',
): boolean {
  if (state?.resourceViewId) return false;
  const view = effectivePluginView(state, ghost);
  if (view === requestedView) return true;
  const panelHtml = ghost.manifest.panel?.html;
  return panelHtml !== undefined && panelHtml === ghost.manifest.mainView?.html;
}

export interface GlobalTabsSnapshot {
  tabs: TabState[];
  legacyDispatchedTabs?: TabState[];
  dismissedInstanceIds: string[];
  placedInstanceIds: string[];
  windowInstanceIds: string[];
  maximizedInstanceIds: string[];
}

const EMPTY: GlobalTabsSnapshot = Object.freeze({
  tabs: [],
  legacyDispatchedTabs: [],
  dismissedInstanceIds: [],
  placedInstanceIds: [],
  windowInstanceIds: [],
  maximizedInstanceIds: [],
}) as GlobalTabsSnapshot;

function stringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string' && !!id) : [];
}

let cache: GlobalTabsSnapshot | null = null;
let cacheOwnerKey: string | null = null;
let activeSidebarSessionId: string | null | undefined = undefined;
const subscribers = new Set<() => void>();
let storageListenerWired = false;

function ownerKey(): string {
  return STORAGE_KEY_PREFIX + (getDataOwnerGeneration().dataOwnerId ?? 'none');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function sanitizeGlobalTabsSnapshot(raw: unknown): GlobalTabsSnapshot {
  if (!isPlainObject(raw)) return EMPTY;
  const tabs: TabState[] = [];
  const legacyDispatchedTabs: TabState[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.tabs)) {
    for (const entry of raw.tabs) {
      if (!isPlainObject(entry)) continue;
      if (typeof entry.id !== 'string' || !entry.id || seen.has(entry.id)) continue;
      if (entry.kind === 'dispatched-task') {
        const state = parseDispatchedTaskTabState(entry.state);
        if (state && entry.id === dispatchedTaskTabId(state)) {
          seen.add(entry.id);
          legacyDispatchedTabs.push({ id: entry.id, kind: entry.kind, state });
        }
        continue;
      }
      if (entry.kind !== 'plugin-view') continue;
      if (!isPlainObject(entry.state) || typeof entry.state.instanceId !== 'string') continue;
      seen.add(entry.id);
      tabs.push({
        id: entry.id,
        kind: 'plugin-view',
        state: {
          instanceId: entry.state.instanceId,
          ...(typeof entry.state.resourceViewId === 'string' ? { resourceViewId: entry.state.resourceViewId } : {}),
          ...(isPlainObject(entry.state.resourceInput) ? { resourceInput: entry.state.resourceInput } : {}),
          ...(entry.state.view === 'panel' || entry.state.view === 'main'
            ? { view: entry.state.view }
            : {}),
        } satisfies PluginViewTabState,
      });
      if (tabs.length >= MAX_GLOBAL_TABS) break;
    }
  }
  return {
    tabs,
    legacyDispatchedTabs,
    dismissedInstanceIds: stringList(raw.dismissedInstanceIds),
    placedInstanceIds: stringList(raw.placedInstanceIds),
    windowInstanceIds: stringList(raw.windowInstanceIds),
    maximizedInstanceIds: stringList(raw.maximizedInstanceIds),
  };
}

function load(): GlobalTabsSnapshot {
  try {
    const raw = window.localStorage.getItem(ownerKey());
    if (!raw) return EMPTY;
    return sanitizeGlobalTabsSnapshot(JSON.parse(raw));
  } catch {
    return EMPTY;
  }
}

function notify(): void {
  for (const cb of [...subscribers]) cb();
}

function ensureStorageListener(): void {
  if (storageListenerWired || typeof window === 'undefined') return;
  storageListenerWired = true;
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== cacheOwnerKey) return;
    cache = null;
    notify();
  });
}

function freshSnapshot(): GlobalTabsSnapshot {
  cache = null;
  return getGlobalTabsSnapshot();
}

export function getGlobalTabsSnapshot(): GlobalTabsSnapshot {
  const key = ownerKey();
  if (cache === null || cacheOwnerKey !== key) {
    cache = load();
    cacheOwnerKey = key;
    ensureStorageListener();
  }
  return cache;
}

export function getGlobalTabs(): TabState[] {
  return getGlobalTabsSnapshot().tabs;
}

export function isGlobalTabId(tabId: string): boolean {
  return getGlobalTabs().some((tab) => tab.id === tabId);
}

export function findGlobalTab(tabId: string): TabState | null {
  return getGlobalTabs().find((tab) => tab.id === tabId) ?? null;
}

function persist(next: GlobalTabsSnapshot): void {
  const key = ownerKey();
  const legacyDispatchedTabs = next.legacyDispatchedTabs ?? [];
  const normalized: GlobalTabsSnapshot = {
    tabs: next.tabs,
    legacyDispatchedTabs,
    dismissedInstanceIds: next.dismissedInstanceIds,
    placedInstanceIds: next.placedInstanceIds,
    windowInstanceIds: next.windowInstanceIds,
    maximizedInstanceIds: next.maximizedInstanceIds,
  };
  cache = normalized;
  cacheOwnerKey = key;
  try {
    if (
      normalized.tabs.length === 0 &&
      legacyDispatchedTabs.length === 0 &&
      normalized.dismissedInstanceIds.length === 0 &&
      normalized.placedInstanceIds.length === 0 &&
      normalized.windowInstanceIds.length === 0 &&
      normalized.maximizedInstanceIds.length === 0
    ) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(
        key,
        JSON.stringify({
          tabs: [...normalized.tabs, ...legacyDispatchedTabs],
          dismissedInstanceIds: normalized.dismissedInstanceIds,
          placedInstanceIds: normalized.placedInstanceIds,
          windowInstanceIds: normalized.windowInstanceIds,
          maximizedInstanceIds: normalized.maximizedInstanceIds,
        }),
      );
    }
  } catch (err) {
    log.warn('persist global tabs failed', { err });
  }
  notify();
}

export function globalTabIdForInstance(instanceId: string): string {
  return `g_${instanceId}`;
}

export function defaultGroupForGhost(ghost: InstalledGhost, view?: PluginViewKind): TabGroupId {
  const { manifest } = ghost;
  const resolved = view ?? (ghostHasDockedPanel(ghost) ? 'panel' : 'main');
  if (resolved === 'main') {
    return manifest.mainView?.open === 'sidebar' ? (manifest.mainView.side ?? 'right') : 'right';
  }
  const position = manifest.panel?.position;
  return position && position !== 'tab' ? position : 'left';
}

export function addGlobalPluginTab(
  instanceId: string,
  opts?: { groupId?: TabGroupId; ghost?: InstalledGhost; view?: PluginViewKind; resourceViewId?: string; resourceInput?: Record<string, unknown> },
): TabState | null {
  const current = freshSnapshot();
  const existing = current.tabs.find(
    (tab) => (tab.state as PluginViewTabState | null)?.instanceId === instanceId &&
      (tab.state as PluginViewTabState).resourceViewId === opts?.resourceViewId,
  );
  const dismissed = current.dismissedInstanceIds.filter((id) => id !== instanceId);
  if (existing) {
    if (opts?.groupId) setTabGroup(existing.id, opts.groupId);
    const existingState = existing.state as PluginViewTabState;
    const wantedView = opts?.view;
    const switched =
      wantedView !== undefined && effectivePluginView(existingState, opts?.ghost) !== wantedView;
    const changedInput = Boolean(opts?.resourceViewId);
    const next = switched || changedInput
      ? { ...existing, state: { ...existingState, ...(switched ? { view: wantedView } : {}),
          ...(changedInput ? { resourceInput: opts?.resourceInput ?? {} } : {}) } as PluginViewTabState }
      : existing;
    if (switched || changedInput || dismissed.length !== current.dismissedInstanceIds.length) {
      persist({
        ...current,
        tabs: switched || changedInput ? current.tabs.map((tab) => (tab === existing ? next : tab)) : current.tabs,
        dismissedInstanceIds: dismissed,
      });
    }
    return next;
  }
  if (current.tabs.length >= MAX_GLOBAL_TABS) {
    log.warn('global tab limit reached', { instanceId });
    return null;
  }
  const view: PluginViewKind | undefined =
    opts?.view ?? (opts?.ghost ? effectivePluginView(undefined, opts.ghost) : undefined);
  const tab: TabState = {
    id: opts?.resourceViewId ? `${globalTabIdForInstance(instanceId)}_view_${opts.resourceViewId}` : globalTabIdForInstance(instanceId),
    kind: 'plugin-view',
    state: { instanceId, ...(view ? { view } : {}), ...(opts?.resourceViewId ? { resourceViewId: opts.resourceViewId } : {}),
      ...(opts?.resourceInput ? { resourceInput: opts.resourceInput } : {}) } satisfies PluginViewTabState,
  };
  let placed = current.placedInstanceIds;
  if (opts?.groupId) {
    setTabGroup(tab.id, opts.groupId);
  } else if (opts?.ghost && !placed.includes(instanceId)) {
    setTabGroup(tab.id, defaultGroupForGhost(opts.ghost, view));
    placed = [...placed, instanceId];
  }
  persist({
    ...current,
    tabs: [...current.tabs, tab],
    dismissedInstanceIds: dismissed,
    placedInstanceIds: placed,
  });
  return tab;
}

export function hasLegacyGlobalDispatchedTabs(): boolean {
  return (getGlobalTabsSnapshot().legacyDispatchedTabs?.length ?? 0) > 0;
}

export function readLegacyGlobalDispatchedTaskTabs(): TabState[] {
  return [...(freshSnapshot().legacyDispatchedTabs ?? [])];
}

export function consumeLegacyGlobalDispatchedTaskTab(tabId: string): boolean {
  const current = freshSnapshot();
  const legacy = current.legacyDispatchedTabs ?? [];
  if (!legacy.some((tab) => tab.id === tabId)) return false;
  persist({
    ...current,
    legacyDispatchedTabs: legacy.filter((tab) => tab.id !== tabId),
  });
  return true;
}

export function removeGlobalTab(tabId: string): void {
  const current = freshSnapshot();
  const tab = current.tabs.find((candidate) => candidate.id === tabId);
  if (!tab) return;
  const instanceId = tab.kind === 'plugin-view' ? (tab.state as PluginViewTabState).instanceId : null;
  const dismissed = instanceId && !current.dismissedInstanceIds.includes(instanceId)
    ? [...current.dismissedInstanceIds, instanceId]
    : current.dismissedInstanceIds;
  clearGroupActiveTabId(tabId);
  persist({
    ...current,
    tabs: current.tabs.filter((candidate) => candidate.id !== tabId),
    dismissedInstanceIds: dismissed,
  });
  if (!isSidebarTabWindow() && isTabPoppedOut(tabId)) {
    void window.electronAPI?.sidebarTabWindow?.closeForTab(tabId).catch((err) => {
      log.warn('close sidebar tab window for removed global tab failed', { tabId, err });
    });
  }
}

export function reorderGlobalTabs(orderedIds: string[]): void {
  const current = freshSnapshot();
  if (orderedIds.length !== current.tabs.length) return;
  const byId = new Map(current.tabs.map((tab) => [tab.id, tab]));
  const next: TabState[] = [];
  for (const id of orderedIds) {
    const tab = byId.get(id);
    if (!tab) return;
    next.push(tab);
  }
  persist({ ...current, tabs: next });
}

export function rememberPluginWindowPlacement(instanceId: string, inWindow: boolean): void {
  const current = freshSnapshot();
  const has = current.windowInstanceIds.includes(instanceId);
  if (has === inWindow) return;
  persist({
    ...current,
    windowInstanceIds: inWindow
      ? [...current.windowInstanceIds, instanceId]
      : current.windowInstanceIds.filter((id) => id !== instanceId),
  });
}

export function isPluginWindowPlacement(instanceId: string): boolean {
  return getGlobalTabsSnapshot().windowInstanceIds.includes(instanceId);
}

export function rememberPluginMaximized(instanceId: string, maximized: boolean): void {
  const current = freshSnapshot();
  const has = current.maximizedInstanceIds.includes(instanceId);
  if (has === maximized) return;
  persist({
    ...current,
    maximizedInstanceIds: maximized
      ? [...current.maximizedInstanceIds, instanceId]
      : current.maximizedInstanceIds.filter((id) => id !== instanceId),
  });
}

export function isPluginMaximizedPlacement(instanceId: string): boolean {
  return getGlobalTabsSnapshot().maximizedInstanceIds.includes(instanceId);
}

export function pluginInstanceIdOfTab(tab: TabState | null | undefined): string | null {
  if (!tab || (tab.kind !== 'plugin-task' && tab.kind !== 'plugin-view')) return null;
  const state = tab.state as { instanceId?: unknown } | null;
  return typeof state?.instanceId === 'string' && state.instanceId ? state.instanceId : null;
}

export function hasPluginPlacementMemory(instanceId: string): boolean {
  const current = getGlobalTabsSnapshot();
  const tabId = globalTabIdForInstance(instanceId);
  return (
    current.windowInstanceIds.includes(instanceId) ||
    current.maximizedInstanceIds.includes(instanceId) ||
    current.placedInstanceIds.includes(instanceId) ||
    tabId in getTabGroupAssignments()
  );
}

export function resetPluginPlacement(instanceId: string, ghost?: InstalledGhost): void {
  const current = freshSnapshot();
  const tabId = globalTabIdForInstance(instanceId);
  clearTabGroup(tabId);
  const presentTab = current.tabs.find((tab) => tab.id === tabId);
  let placed = current.placedInstanceIds.filter((id) => id !== instanceId);
  if (presentTab && ghost) {
    setTabGroup(
      tabId,
      defaultGroupForGhost(
        ghost,
        effectivePluginView(presentTab.state as PluginViewTabState, ghost),
      ),
    );
    placed = [...placed, instanceId];
  }
  persist({
    ...current,
    placedInstanceIds: placed,
    windowInstanceIds: current.windowInstanceIds.filter((id) => id !== instanceId),
    maximizedInstanceIds: current.maximizedInstanceIds.filter((id) => id !== instanceId),
  });
}

export function globalTabTitleForGhost(ghost: InstalledGhost, view?: PluginViewKind): string {
  const { manifest } = ghost;
  const resolved = view ?? effectivePluginView(undefined, ghost);
  const first = resolved === 'main' ? manifest.mainView?.title : manifest.panel?.title;
  const second = resolved === 'main' ? manifest.panel?.title : manifest.mainView?.title;
  return first ?? second ?? manifest.name;
}

export function findGlobalTabByInstance(instanceId: string): TabState | null {
  return (
    getGlobalTabs().find(
      (tab) => (tab.state as PluginViewTabState | null)?.instanceId === instanceId && !(tab.state as PluginViewTabState).resourceViewId,
    ) ?? null
  );
}

export function isAutoGlobalPanelGhost(ghost: InstalledGhost): boolean {
  return (
    ghost.enabled !== false &&
    ghost.manifest.panel !== undefined &&
    ghost.manifest.panel.position !== 'tab'
  );
}

export function isGlobalTabCapableGhost(ghost: InstalledGhost): boolean {
  return (
    ghost.enabled !== false &&
    (ghost.manifest.mainView !== undefined || isAutoGlobalPanelGhost(ghost))
  );
}

const LEGACY_PANEL_BUBBLE_KEY = 'xdt:ghostPanelBubble:v1';

function legacyMinimizedInstanceIds(): Set<string> {
  const out = new Set<string>();
  try {
    const raw = window.localStorage.getItem(LEGACY_PANEL_BUBBLE_KEY);
    if (!raw) return out;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return out;
    for (const [id, entry] of Object.entries(parsed)) {
      if ((entry as { minimized?: unknown } | null)?.minimized === true) out.add(id);
    }
  } catch {
  }
  return out;
}

function legacyPanelEdge(instanceId: string): TabGroupId | null {
  try {
    const layout = window.electronAPI?.layout?.getStateSync().layout as Layout | undefined;
    return layout ? paneEdgeRelativeToChat(layout, ghostPanelKind(instanceId)) : null;
  } catch {
    return null;
  }
}

export function reconcileGlobalPluginTabs(ghosts: readonly InstalledGhost[]): void {
  const current = freshSnapshot();
  const installed = new Map(ghosts.map((ghost) => [installedGhostStoragePart(ghost), ghost]));
  let tabs = current.tabs.filter((tab) => {
    if (tab.kind !== 'plugin-view') return true;
    const state = tab.state as PluginViewTabState;
    const ghost = installed.get(state.instanceId);
    return ghost && (ghost.manifest.id !== 'buildr-workspace' || state.resourceViewId || !ghost.manifest.mainView?.workspaceWeb ||
      effectivePluginView(state, ghost) !== 'main');
  });
  let dismissed = current.dismissedInstanceIds.filter((id) => installed.has(id));
  let placed = current.placedInstanceIds.filter((id) => installed.has(id));
  const windowed = current.windowInstanceIds.filter((id) => installed.has(id));
  const maximized = current.maximizedInstanceIds.filter((id) => installed.has(id));
  const present = new Set(tabs.filter(tab => tab.kind === 'plugin-view')
    .map(tab => (tab.state as PluginViewTabState).instanceId));
  let legacyMinimized: Set<string> | undefined;
  for (const [instanceId, ghost] of installed) {
    if (!isAutoGlobalPanelGhost(ghost)) continue;
    if (present.has(instanceId) || dismissed.includes(instanceId)) continue;
    const tabId = globalTabIdForInstance(instanceId);
    if (!placed.includes(instanceId)) {
      legacyMinimized ??= legacyMinimizedInstanceIds();
      if (legacyMinimized.has(instanceId)) {
        dismissed = [...dismissed, instanceId];
        continue;
      }
      setTabGroup(tabId, legacyPanelEdge(instanceId) ?? defaultGroupForGhost(ghost, 'panel'));
      placed = [...placed, instanceId];
    }
    tabs = [...tabs, { id: tabId, kind: 'plugin-view', state: { instanceId, view: 'panel' } }];
    present.add(instanceId);
  }
  if (
    tabs.length === current.tabs.length &&
    tabs.every((tab, index) => tab === current.tabs[index]) &&
    dismissed.length === current.dismissedInstanceIds.length &&
    placed.length === current.placedInstanceIds.length &&
    windowed.length === current.windowInstanceIds.length &&
    maximized.length === current.maximizedInstanceIds.length
  ) {
    return;
  }
  for (const id of current.placedInstanceIds) {
    if (!installed.has(id)) clearTabGroup(globalTabIdForInstance(id));
  }
  for (const tab of current.tabs) {
    if (!tabs.includes(tab)) {
      clearTabGroup(tab.id);
      clearGroupActiveTabId(tab.id);
    }
  }
  persist({
    tabs,
    legacyDispatchedTabs: current.legacyDispatchedTabs,
    dismissedInstanceIds: dismissed,
    placedInstanceIds: placed,
    windowInstanceIds: windowed,
    maximizedInstanceIds: maximized,
  });
}

export function activateGlobalTab(
  tabId: string,
  sessionId: string | null = getCurrentRightSidebarSessionId(),
  groupId?: TabGroupId,
): boolean {
  if (!isGlobalTabId(tabId)) return false;
  beginSidebarSelection();
  setGroupActiveTabId(groupId ?? getTabGroup(tabId), sessionId, tabId);
  return true;
}

export function revealSessionTab(sessionId: string, tabId: string): void {
  if (!isTabPoppedOut(tabId)) {
    setGroupActiveTabId(getTabGroup(tabId), sessionId, tabId);
  }
  requestRevealSessionTab(sessionId, tabId);
}

export function getActiveSidebarSessionId(): string | null | undefined {
  return activeSidebarSessionId;
}

export function setActiveSidebarSessionId(sessionId: string | null | undefined): void {
  activeSidebarSessionId = sessionId;
}

export function isSidebarSessionActive(sessionId: string): boolean {
  return activeSidebarSessionId === undefined || activeSidebarSessionId === sessionId;
}

type RevealSessionTabListener = (sessionId: string, tabId: string) => void;
const revealListeners = new Set<RevealSessionTabListener>();

export function requestRevealSessionTab(sessionId: string, tabId: string): void {
  for (const listener of revealListeners) listener(sessionId, tabId);
}

export function subscribeRevealSessionTab(listener: RevealSessionTabListener): () => void {
  revealListeners.add(listener);
  return () => {
    revealListeners.delete(listener);
  };
}

export function subscribeGlobalTabs(cb: () => void): () => void {
  getGlobalTabsSnapshot();
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

export function useGlobalTabs(): TabState[] {
  return useSyncExternalStore(subscribeGlobalTabs, getGlobalTabs);
}

export function __resetGlobalTabsForTest(): void {
  cache = null;
  cacheOwnerKey = null;
  activeSidebarSessionId = undefined;
  subscribers.clear();
}
