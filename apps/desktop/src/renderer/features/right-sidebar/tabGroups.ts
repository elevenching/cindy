import { useSyncExternalStore } from 'react';

import { isTabGroupId, TAB_GROUP_IDS, type TabGroupId } from '../../../shared/layoutTree';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';

export { TAB_GROUP_IDS };
export type { TabGroupId };

const log = createLogger('rightSidebar.tabGroups');

const STORAGE_KEY_PREFIX = 'xdt:sidebarTabGroups:v1:';
const RESET_KEY_PREFIX = 'xdt:sidebarTabGroupReset:v1:';
const ACTIVE_STORAGE_KEY_PREFIX = 'xdt:sidebarGroupActive:v1:';
const MAX_ENTRIES = 1000;
const MAX_ACTIVE_ENTRIES = 200;
export const DEFAULT_TAB_GROUP: TabGroupId = 'right';

export type TabGroupAssignments = Readonly<Record<string, TabGroupId>>;
type GroupActiveMap = Record<string, string>;

const EMPTY: TabGroupAssignments = Object.freeze({}) as TabGroupAssignments;
const EMPTY_ACTIVE: Readonly<GroupActiveMap> = Object.freeze({}) as Readonly<GroupActiveMap>;

let cache: TabGroupAssignments | null = null;
let cacheOwnerKey: string | null = null;
let activeCache: Readonly<GroupActiveMap> | null = null;
let activeCacheOwnerKey: string | null = null;
let currentRightSidebarSessionId: string | null = null;
const subscribers = new Set<() => void>();
let storageListenerWired = false;

function ownerKey(): string {
  return STORAGE_KEY_PREFIX + (getDataOwnerGeneration().dataOwnerId ?? 'none');
}

function activeOwnerKey(): string {
  return ACTIVE_STORAGE_KEY_PREFIX + (getDataOwnerGeneration().dataOwnerId ?? 'none');
}

function resetKey(key: string): string {
  return RESET_KEY_PREFIX + key.slice(STORAGE_KEY_PREFIX.length);
}

export function prepareTabGroupReset(): { token: string; finish: (persisted: boolean) => boolean } | null {
  const key = ownerKey();
  const pendingKey = resetKey(key);
  const token = crypto.randomUUID();
  try {
    window.localStorage.setItem(pendingKey, token);
  } catch (err) {
    log.warn('prepare tab group reset failed', { err });
    return null;
  }
  notify();
  return {
    token,
    finish: (persisted) => {
      let cleared = false;
      try {
        if (window.localStorage.getItem(pendingKey) !== token) return persisted;
        if (persisted) {
          window.localStorage.removeItem(key);
          if (cacheOwnerKey === key) cache = EMPTY;
          const activeKeyName = activeOwnerKey();
          window.localStorage.removeItem(activeKeyName);
          if (activeCacheOwnerKey === activeKeyName) activeCache = EMPTY_ACTIVE;
          cleared = true;
        }
      } catch (err) {
        log.warn('reset tab group assignments failed', { err });
      } finally {
        try {
          if (window.localStorage.getItem(pendingKey) === token) {
            window.localStorage.removeItem(pendingKey);
          }
        } catch (err) {
          log.warn('release tab group reset failed', { err });
          try {
            if (window.localStorage.getItem(pendingKey) === token) {
              window.localStorage.setItem(pendingKey, '');
            }
          } catch {
            cleared = false;
          }
        }
        notify();
      }
      return cleared;
    },
  };
}

export function getPendingTabGroupResetToken(): string | null {
  try {
    return window.localStorage.getItem(resetKey(ownerKey())) || null;
  } catch {
    return null;
  }
}

export function sanitizeTabGroupAssignments(raw: unknown): TabGroupAssignments {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return EMPTY;
  const out: Record<string, TabGroupId> = {};
  let count = 0;
  for (const [tabId, groupId] of Object.entries(raw as Record<string, unknown>)) {
    if (!tabId || !isTabGroupId(groupId) || groupId === DEFAULT_TAB_GROUP) continue;
    out[tabId] = groupId;
    if (++count >= MAX_ENTRIES) break;
  }
  return out;
}

function load(): TabGroupAssignments {
  try {
    const raw = window.localStorage.getItem(ownerKey());
    if (!raw) return EMPTY;
    return sanitizeTabGroupAssignments(JSON.parse(raw));
  } catch {
    return EMPTY;
  }
}

function isValidActiveKey(key: string): boolean {
  const sep = key.indexOf('|');
  if (sep <= 0) return false;
  return isTabGroupId(key.slice(0, sep));
}

function sanitizeGroupActive(raw: unknown): Readonly<GroupActiveMap> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return EMPTY_ACTIVE;
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidActiveKey(key) || typeof value !== 'string' || !value) continue;
    entries.push([key, value]);
  }
  const sliced = entries.length > MAX_ACTIVE_ENTRIES ? entries.slice(-MAX_ACTIVE_ENTRIES) : entries;
  if (sliced.length === 0) return EMPTY_ACTIVE;
  const out: GroupActiveMap = {};
  for (const [key, value] of sliced) out[key] = value;
  return out;
}

function loadGroupActive(): Readonly<GroupActiveMap> {
  try {
    const raw = window.localStorage.getItem(activeOwnerKey());
    if (!raw) return EMPTY_ACTIVE;
    return sanitizeGroupActive(JSON.parse(raw));
  } catch {
    return EMPTY_ACTIVE;
  }
}

function notify(): void {
  for (const cb of [...subscribers]) cb();
}

function ensureStorageListener(): void {
  if (storageListenerWired || typeof window === 'undefined') return;
  storageListenerWired = true;
  window.addEventListener('storage', (event) => {
    const assignmentsChanged =
      event.key === null || event.key === cacheOwnerKey || event.key === resetKey(ownerKey());
    const activeChanged =
      event.key === null || event.key === activeCacheOwnerKey || event.key === activeOwnerKey();
    if (!assignmentsChanged && !activeChanged) return;
    if (assignmentsChanged) cache = null;
    if (activeChanged) activeCache = null;
    notify();
  });
}

function freshAssignments(): TabGroupAssignments {
  cache = null;
  return getTabGroupAssignments();
}

function getGroupActiveMap(): Readonly<GroupActiveMap> {
  const key = activeOwnerKey();
  if (activeCache === null || activeCacheOwnerKey !== key) {
    activeCache = loadGroupActive();
    activeCacheOwnerKey = key;
    ensureStorageListener();
  }
  return activeCache;
}

function freshGroupActiveMap(): Readonly<GroupActiveMap> {
  activeCache = null;
  return getGroupActiveMap();
}

function persistGroupActive(next: GroupActiveMap): void {
  const key = activeOwnerKey();
  const isEmpty = Object.keys(next).length === 0;
  activeCache = isEmpty ? EMPTY_ACTIVE : next;
  activeCacheOwnerKey = key;
  try {
    if (isEmpty) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(next));
  } catch (err) {
    log.warn('persist group active tabs failed', { err });
  }
  notify();
}

export function getTabGroupAssignments(): TabGroupAssignments {
  const key = ownerKey();
  if (cache === null || cacheOwnerKey !== key) {
    cache = load();
    cacheOwnerKey = key;
    ensureStorageListener();
  }
  return cache;
}

function persist(next: Record<string, TabGroupId>): void {
  const key = ownerKey();
  cache = next;
  cacheOwnerKey = key;
  try {
    if (Object.keys(next).length === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(next));
  } catch (err) {
    log.warn('persist tab group assignments failed', { err });
  }
  notify();
}

export function getTabGroup(tabId: string): TabGroupId {
  return getTabGroupAssignments()[tabId] ?? DEFAULT_TAB_GROUP;
}

export function tabGroupOf(assignments: TabGroupAssignments, tabId: string): TabGroupId {
  return assignments[tabId] ?? DEFAULT_TAB_GROUP;
}

export function setTabGroup(tabId: string, groupId: TabGroupId): void {
  const current = freshAssignments();
  if (tabGroupOf(current, tabId) === groupId) return;
  const next: Record<string, TabGroupId> = { ...current };
  if (groupId === DEFAULT_TAB_GROUP) {
    delete next[tabId];
  } else {
    delete next[tabId];
    next[tabId] = groupId;
    const keys = Object.keys(next);
    for (let i = 0; keys.length - i > MAX_ENTRIES; i++) delete next[keys[i]];
  }
  persist(next);
}

export function clearTabGroup(tabId: string): void {
  const current = freshAssignments();
  if (!(tabId in current)) return;
  const next = { ...current };
  delete next[tabId];
  persist(next);
}

function activeKey(groupId: TabGroupId, sessionId: string | null): string {
  return `${groupId}|${sessionId ?? ''}`;
}

export function getGroupActiveTabId(groupId: TabGroupId, sessionId: string | null): string | null {
  return getGroupActiveMap()[activeKey(groupId, sessionId)] ?? null;
}

export function setGroupActiveTabId(
  groupId: TabGroupId,
  sessionId: string | null,
  tabId: string | null,
): void {
  const key = activeKey(groupId, sessionId);
  const current = freshGroupActiveMap();
  const prev = current[key] ?? null;
  if (prev === tabId) return;
  const next: GroupActiveMap = { ...current };
  delete next[key];
  if (tabId !== null) {
    next[key] = tabId;
    const keys = Object.keys(next);
    for (let i = 0; keys.length - i > MAX_ACTIVE_ENTRIES; i++) delete next[keys[i]];
  }
  persistGroupActive(next);
}

export function clearGroupActiveTabId(tabId: string): void {
  if (!tabId) return;
  const current = freshGroupActiveMap();
  let changed = false;
  const next: GroupActiveMap = {};
  for (const [key, value] of Object.entries(current)) {
    if (value === tabId) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  if (changed) persistGroupActive(next);
}

export function getCurrentRightSidebarSessionId(): string | null {
  return currentRightSidebarSessionId;
}

export function setCurrentRightSidebarSessionId(sessionId: string | null): void {
  currentRightSidebarSessionId = sessionId;
}

export function subscribeTabGroups(cb: () => void): () => void {
  getTabGroupAssignments();
  subscribers.add(cb);
  const unsubscribeOwner = subscribeDataOwnerGeneration(cb);
  return () => {
    subscribers.delete(cb);
    unsubscribeOwner();
  };
}

export function useTabGroupAssignments(): TabGroupAssignments {
  return useSyncExternalStore(subscribeTabGroups, getTabGroupAssignments);
}

export function usePendingTabGroupResetToken(): string | null {
  return useSyncExternalStore(subscribeTabGroups, getPendingTabGroupResetToken);
}

export function tabGroupLabelKey(groupId: TabGroupId): string {
  return `rightSidebar.tabGroups.${groupId}`;
}

export function __resetTabGroupsForTest(): void {
  cache = null;
  cacheOwnerKey = null;
  activeCache = null;
  activeCacheOwnerKey = null;
  currentRightSidebarSessionId = null;
  subscribers.clear();
  try {
    window.localStorage.removeItem(activeOwnerKey());
  } catch {
  }
}
