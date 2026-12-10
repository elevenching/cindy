// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  __resetTabGroupsForTest,
  clearGroupActiveTabId,
  clearTabGroup,
  getGroupActiveTabId,
  getTabGroup,
  getTabGroupAssignments,
  prepareTabGroupReset,
  sanitizeTabGroupAssignments,
  setGroupActiveTabId,
  setTabGroup,
  subscribeTabGroups,
} from '../tabGroups';

const KEY = 'xdt:sidebarTabGroups:v1:owner-a';
const ACTIVE_KEY = 'xdt:sidebarGroupActive:v1:owner-a';

beforeEach(() => {
  window.localStorage.clear();
  __resetTabGroupsForTest();
  setDataOwnerGeneration('owner-a', 1);
});

afterEach(() => {
  __resetTabGroupsForTest();
  window.localStorage.clear();
});

describe('tabGroups', () => {
  it('defaults to the right group, persists per data owner and drops entries moved back', () => {
    expect(getTabGroup('t1')).toBe('right');
    let notified = 0;
    const off = subscribeTabGroups(() => notified++);
    setTabGroup('t1', 'left');
    expect(getTabGroup('t1')).toBe('left');
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual({ t1: 'left' });
    expect(notified).toBe(1);

    setTabGroup('t1', 'left');
    expect(notified).toBe(1);
    setTabGroup('t1', 'right');
    expect(getTabGroup('t1')).toBe('right');
    expect(window.localStorage.getItem(KEY)).toBeNull();

    setTabGroup('t2', 'bottom');
    setDataOwnerGeneration('owner-b', 1);
    expect(getTabGroup('t2')).toBe('right');
    setDataOwnerGeneration('owner-a', 1);
    expect(getTabGroup('t2')).toBe('bottom');
    clearTabGroup('t2');
    expect(getTabGroupAssignments()).toEqual({});
    off();
  });

  it('syncs writes from another window through the storage event', () => {
    expect(getTabGroup('t9')).toBe('right');
    window.localStorage.setItem(KEY, JSON.stringify({ t9: 'top' }));
    window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
    expect(getTabGroup('t9')).toBe('top');
  });

  it('keeps a per-group, per-task active memory and sanitizes persisted data', () => {
    expect(getGroupActiveTabId('left', 's1')).toBeNull();
    setGroupActiveTabId('left', 's1', 'tab-a');
    expect(getGroupActiveTabId('left', 's1')).toBe('tab-a');
    expect(getGroupActiveTabId('left', 's2')).toBeNull();
    expect(getGroupActiveTabId('bottom', 's1')).toBeNull();
    setGroupActiveTabId('left', 's1', null);
    expect(getGroupActiveTabId('left', 's1')).toBeNull();

    expect(
      sanitizeTabGroupAssignments({ a: 'left', b: 'right', c: 'nowhere', '': 'top', d: 3 }),
    ).toEqual({ a: 'left' });
    expect(sanitizeTabGroupAssignments(['left'])).toEqual({});
  });

  it('persists groupActive per data owner, syncs across storage events, evicts LRU beyond 200, and clears by tabId', () => {
    setGroupActiveTabId('right', 'partner-a', 'g_plugin');
    expect(getGroupActiveTabId('right', 'partner-a')).toBe('g_plugin');
    expect(getGroupActiveTabId('right', 'partner-b')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(ACTIVE_KEY)!)).toEqual({
      'right|partner-a': 'g_plugin',
    });

    setDataOwnerGeneration('owner-b', 1);
    expect(getGroupActiveTabId('right', 'partner-a')).toBeNull();
    setDataOwnerGeneration('owner-a', 1);
    expect(getGroupActiveTabId('right', 'partner-a')).toBe('g_plugin');

    window.localStorage.setItem(ACTIVE_KEY, JSON.stringify({ 'right|partner-a': 'tab-2', 'bad|s': 'x' }));
    window.dispatchEvent(new StorageEvent('storage', { key: ACTIVE_KEY }));
    expect(getGroupActiveTabId('right', 'partner-a')).toBe('tab-2');
    expect(getGroupActiveTabId('bad' as never, 's')).toBeNull();

    clearGroupActiveTabId('tab-2');
    expect(getGroupActiveTabId('right', 'partner-a')).toBeNull();
    expect(window.localStorage.getItem(ACTIVE_KEY)).toBeNull();

    for (let i = 0; i < 205; i++) {
      setGroupActiveTabId('right', `s-${i}`, `tab-${i}`);
    }
    expect(getGroupActiveTabId('right', 's-0')).toBeNull();
    expect(getGroupActiveTabId('right', 's-204')).toBe('tab-204');

    setTabGroup('tab-x', 'left');
    const reset = prepareTabGroupReset();
    expect(reset?.finish(true)).toBe(true);
    expect(getGroupActiveTabId('right', 's-204')).toBeNull();
    expect(getTabGroup('tab-x')).toBe('right');
  });

  it('keeps persisted tab group assignments across __resetTabGroupsForTest while clearing active memory', () => {
    setTabGroup('persisted-tab', 'left');
    setGroupActiveTabId('right', 's1', 'active-tab');
    __resetTabGroupsForTest();
    expect(getTabGroup('persisted-tab')).toBe('left');
    expect(getGroupActiveTabId('right', 's1')).toBeNull();
  });
});
