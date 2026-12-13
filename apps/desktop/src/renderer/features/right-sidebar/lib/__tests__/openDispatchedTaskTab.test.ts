// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SidebarVisibilityRequestOptions } from '../sidebarCommands';

const mocks = vi.hoisted(() => ({
  recordedDispatchIds: [] as string[],
  remoteBots: [] as Array<Record<string, unknown>>,
  localSessions: new Map<string, Record<string, unknown>>(),
  remoteDeviceSessions: new Map<string, Array<Record<string, unknown>>>(),
  profiles: [] as Array<Record<string, unknown>>,
  routeCommand: vi.fn(async (): Promise<'attached' | 'routed' | 'queued' | 'stale-context'> => 'attached'),
  visibilityCalls: [] as Array<{ visibility: string; opts: SidebarVisibilityRequestOptions }>,
  focusTabWindow: vi.fn(async () => undefined),
  openBotGlanceTab: vi.fn(async () => 'bot-glance-1'),
}));

vi.mock('@/features/bots/botFollowScopes', () => ({
  recordedBotDispatchIds: vi.fn(async () => mocks.recordedDispatchIds),
}));

vi.mock('@/features/bots/useRemoteBots', () => ({
  readRemoteBots: () => mocks.remoteBots,
}));

vi.mock('@/features/bots/botStore', () => ({
  ensureBotProfilesLoaded: vi.fn(async () => mocks.profiles),
}));

vi.mock('@/features/bots/botSessionOwners', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/bots/botSessionOwners')>();
  return {
    ...actual,
    readLoadedBotProfiles: () => mocks.profiles,
  };
});

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  remoteProjectsStore: {
    getDeviceSessions: (deviceId: string) => mocks.remoteDeviceSessions.get(deviceId) ?? [],
  },
}));

vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: {
    findById: (id: string) => mocks.localSessions.get(id) ?? null,
  },
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async (id: string) => mocks.localSessions.get(id) ?? null),
}));

vi.mock('../detachedSidebarRouting', () => ({
  routeSidebarCommand: mocks.routeCommand,
}));

vi.mock('../openBotGlanceTab', () => ({
  openBotGlanceTab: mocks.openBotGlanceTab,
}));

import { setDataOwnerGeneration, __testing as dataOwnerTesting } from '@/contexts/dataOwnerGeneration';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import {
  __resetSidebarTabWindowsStateForTest,
  __setSidebarTabWindowsStateForTest,
} from '@/lib/sidebarTabWindowState';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  getGlobalTabs,
} from '../../globalTabs';
import { _resetStore, addTab, getBucket } from '../../store';
import {
  __resetTabGroupsForTest,
  getGroupActiveTabId,
  getTabGroup,
  setCurrentRightSidebarSessionId,
  setTabGroup,
} from '../../tabGroups';
import { dispatchedTaskTabId } from '../../dispatchedTaskTabState';
import { _resetSidebarCommandsForTests, onRequestRightSidebarVisibility } from '../sidebarCommands';
import {
  openDispatchedTaskIfKnown,
  openDispatchedTaskTab,
  resolveDispatchedTaskHost,
} from '../openDispatchedTaskTab';
import { migrateLegacyDispatchedTaskTabs } from '../migrateLegacyDispatchedTaskTabs';

let offVisibility: (() => void) | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  _resetStore();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  __resetSidebarTabWindowsStateForTest();
  _resetSidebarCommandsForTests();
  dataOwnerTesting.reset();
  setDataOwnerGeneration('owner-a', 1);
  setCurrentAuthDeviceId('this-mac');
  mocks.recordedDispatchIds = [];
  mocks.remoteBots = [];
  mocks.localSessions.clear();
  mocks.remoteDeviceSessions.clear();
  mocks.profiles = [
    {
      id: 'cindy-default',
      name: 'Cindy',
      status: 'active',
      sessions: [{ id: 'cindy-canonical', role: 'canonical' }],
    },
    {
      id: 'work-bot',
      name: '工作',
      status: 'active',
      sessions: [{ id: 'work-canonical', role: 'canonical' }],
    },
  ];
  mocks.routeCommand.mockResolvedValue('attached');
  mocks.visibilityCalls = [];
  offVisibility = onRequestRightSidebarVisibility((visibility, opts) => {
    mocks.visibilityCalls.push({ visibility, opts });
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      sidebarTabWindow: { focus: mocks.focusTabWindow },
    },
  });
});

afterEach(() => {
  offVisibility?.();
  offVisibility = null;
  _resetStore();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  __resetSidebarTabWindowsStateForTest();
  _resetSidebarCommandsForTests();
  setCurrentAuthDeviceId(null);
  dataOwnerTesting.reset();
  window.localStorage.clear();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('resolveDispatchedTaskHost & openDispatchedTaskTab', () => {
  it('resolves partner ownership by origin, followScopes, remoteBots, companion, projectDir, and unowned fallback', async () => {
    mocks.localSessions.set('by-origin', {
      id: 'by-origin',
      createdBySession: { kind: 'session', sessionId: 'cindy-canonical', botId: 'cindy-default' },
    });
    expect(await resolveDispatchedTaskHost({ sessionId: 'by-origin' })).toMatchObject({
      hostSessionId: 'cindy-canonical',
      bot: { id: 'cindy-default', name: 'Cindy' },
      route: '/bots/cindy-default/session/cindy-canonical',
      confirmedDispatch: true,
    });

    mocks.localSessions.set('by-scope', { id: 'by-scope' });
    mocks.recordedDispatchIds = ['work-bot'];
    expect(await resolveDispatchedTaskHost({ sessionId: 'by-scope' })).toMatchObject({
      hostSessionId: 'work-canonical',
      bot: { id: 'work-bot', name: '工作' },
      route: '/bots/work-bot/session/work-canonical',
      confirmedDispatch: true,
    });
    mocks.recordedDispatchIds = [];

    mocks.remoteBots = [
      {
        id: 'remote-cindy',
        name: 'Remote Cindy',
        deviceId: 'remote-mac',
        deviceName: 'Mac Mini',
        sessionId: 'remote-cindy-canonical',
        delegatedSessionIds: ['remote-child-1'],
      },
    ];
    expect(
      await resolveDispatchedTaskHost({ sessionId: 'remote-child-1', deviceId: 'remote-mac' }),
    ).toMatchObject({
      hostSessionId: 'remote-cindy-canonical',
      bot: { id: 'remote-cindy', name: 'Remote Cindy', deviceId: 'remote-mac' },
      route: '/bots/remote/remote-mac/remote-cindy/session/remote-cindy-canonical',
      confirmedDispatch: true,
    });

    mocks.localSessions.set('by-companion', {
      id: 'by-companion',
      companion: { id: 'cindy-default' },
    });
    expect(
      await resolveDispatchedTaskHost({ sessionId: 'by-companion', confirmed: true }),
    ).toMatchObject({
      hostSessionId: 'cindy-canonical',
      confirmedDispatch: true,
    });

    mocks.localSessions.set('by-project-dir', {
      id: 'by-project-dir',
      projectDir: '/Users/me/.cindy/owners/me/bots/work-bot/workspace',
    });
    expect(
      await resolveDispatchedTaskHost({ sessionId: 'by-project-dir', confirmed: true }),
    ).toMatchObject({
      hostSessionId: 'work-canonical',
      confirmedDispatch: true,
    });

    mocks.localSessions.set('unowned', { id: 'unowned' });
    setCurrentRightSidebarSessionId('current-active-session');
    expect(
      await resolveDispatchedTaskHost({ sessionId: 'unowned', confirmed: true }),
    ).toMatchObject({
      hostSessionId: 'current-active-session',
      confirmedDispatch: true,
    });
  });

  it('isolates dispatched-task tabs per partner session, coalesces concurrent opens, and assigns unique tab IDs', async () => {
    mocks.localSessions.set('cindy-exec-1', {
      id: 'cindy-exec-1',
      createdBySession: { kind: 'session', sessionId: 'cindy-canonical', botId: 'cindy-default' },
    });
    mocks.localSessions.set('work-exec-1', {
      id: 'work-exec-1',
      createdBySession: { kind: 'session', sessionId: 'work-canonical', botId: 'work-bot' },
    });

    await Promise.all([
      openDispatchedTaskTab('cindy-exec-1'),
      openDispatchedTaskTab('cindy-exec-1'),
    ]);
    await openDispatchedTaskTab('work-exec-1');
    await openDispatchedTaskTab('unowned-exec', 'remote-mac', () => true, {
      fallbackHostSessionId: 'ordinary-session',
    });

    expect(getGlobalTabs()).toEqual([]);
    expect(getBucket('cindy-canonical').tabs.map((tab) => tab.state)).toEqual([
      { sessionId: 'cindy-exec-1', deviceId: null },
    ]);
    expect(getBucket('work-canonical').tabs.map((tab) => tab.state)).toEqual([
      { sessionId: 'work-exec-1', deviceId: null },
    ]);
    expect(getBucket('ordinary-session').tabs.map((tab) => tab.state)).toEqual([
      { sessionId: 'unowned-exec', deviceId: 'remote-mac' },
    ]);

    const cindyTabId = getBucket('cindy-canonical').tabs[0].id;
    const workTabId = getBucket('work-canonical').tabs[0].id;
    expect(cindyTabId).not.toBe(workTabId);
    expect(getGroupActiveTabId('right', 'cindy-canonical')).toBe(cindyTabId);
    expect(getGroupActiveTabId('right', 'work-canonical')).toBe(workTabId);

    __setSidebarTabWindowsStateForTest({
      [cindyTabId]: { windowId: 'win-1', sessionId: 'cindy-canonical', open: true },
    });
    await openDispatchedTaskTab('cindy-exec-1');
    expect(mocks.focusTabWindow).toHaveBeenCalledExactlyOnceWith(cindyTabId);
  });

  it('handles detached queued, routed, and stale-context responses cleanly', async () => {
    mocks.localSessions.set('work-exec', {
      id: 'work-exec',
      createdBySession: { kind: 'session', sessionId: 'work-canonical', botId: 'work-bot' },
    });
    mocks.routeCommand.mockResolvedValueOnce('queued');
    await expect(
      openDispatchedTaskTab('work-exec', null, () => true, { skipAutoNavigate: true }),
    ).resolves.toBeUndefined();
    expect(mocks.routeCommand).toHaveBeenCalledWith({
      type: 'open-dispatched-task',
      hostSessionId: 'work-canonical',
      sessionId: 'work-exec',
      deviceId: null,
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    });
    expect(mocks.visibilityCalls.at(-1)).toEqual({
      visibility: 'open',
      opts: { sessionId: 'work-canonical', userInitiated: true, skipNavigate: true },
    });

    mocks.routeCommand.mockResolvedValueOnce('routed');
    await expect(openDispatchedTaskTab('work-exec')).resolves.toBeUndefined();

    mocks.routeCommand.mockResolvedValueOnce('stale-context');
    await expect(openDispatchedTaskTab('work-exec')).rejects.toThrow('HOST_NOT_READY');
  });

  it('uses the same task slot for attached Agent Bot dispatches and keeps detached routing intact', async () => {
    mocks.profiles[1].capabilities = { workMode: 'agent-duplex' };
    const options = { hostSessionId: 'work-canonical' };
    await openDispatchedTaskTab('local-task', null, undefined, options);
    expect(mocks.openBotGlanceTab).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'work-canonical', selectedTaskId: 'local-task', bot: expect.objectContaining({ name: '工作' }),
    }));
    expect(getBucket('work-canonical').tabs).toHaveLength(0);
    mocks.routeCommand.mockResolvedValueOnce('routed');
    await openDispatchedTaskTab('detached-task', null, undefined, options);
    expect(mocks.openBotGlanceTab).toHaveBeenCalledTimes(1);
  });

  it('routes unified openDispatchedTaskIfKnown to partner bot-glance when preferBotGlance is true, without creating a dispatched-task tab', async () => {
    mocks.localSessions.set('exec-1', {
      id: 'exec-1',
      createdBySession: { kind: 'session', sessionId: 'cindy-canonical', botId: 'cindy-default' },
    });
    const navigate = vi.fn();
    window.location.hash = '#/cc-agent/other';
    const handled = await openDispatchedTaskIfKnown(
      { sessionId: 'exec-1', preferBotGlance: true },
      navigate,
      () => true,
    );
    expect(handled).toBe(true);
    expect(mocks.openBotGlanceTab).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'cindy-canonical',
      bot: {
        id: 'cindy-default',
        name: 'Cindy',
        templateId: undefined,
        avatar: undefined,
        avatarColor: undefined,
      },
      selectedTaskId: 'exec-1',
      selectedTaskDeviceId: null,
      userInitiated: true,
      skipAutoNavigate: true,
      isCurrent: expect.any(Function),
    });
    expect(getBucket('cindy-canonical').tabs).toEqual([]);
    expect(navigate).toHaveBeenCalledWith('/bots/cindy-default/session/cindy-canonical');
  });
});

describe('migrateLegacyDispatchedTaskTabs', () => {
  it('migrates legacy dispatched-task entries to owner partner buckets and falls back unowned entries without hijacking active tabs', async () => {
    mocks.localSessions.set('legacy-cindy-exec', {
      id: 'legacy-cindy-exec',
      createdBySession: { kind: 'session', sessionId: 'cindy-canonical', botId: 'cindy-default' },
    });
    mocks.localSessions.set('legacy-unowned-exec', { id: 'legacy-unowned-exec' });
    mocks.localSessions.set('legacy-dup-exec', {
      id: 'legacy-dup-exec',
      createdBySession: { kind: 'session', sessionId: 'work-canonical', botId: 'work-bot' },
    });

    await addTab('work-canonical', 'dispatched-task', {
      sessionId: 'legacy-dup-exec',
      deviceId: null,
    });
    const existingCindyTab = await addTab('cindy-canonical', 'file-browser', null);

    const legacyCindyId = dispatchedTaskTabId({ sessionId: 'legacy-cindy-exec', deviceId: null });
    const legacyUnownedId = dispatchedTaskTabId({ sessionId: 'legacy-unowned-exec', deviceId: null });
    const legacyDupId = dispatchedTaskTabId({ sessionId: 'legacy-dup-exec', deviceId: null });
    setTabGroup(legacyCindyId, 'left');

    const storageKey = 'xdt:rightSidebarGlobalTabs:v1:owner-a';
    window.localStorage.setItem(
      storageKey,
      JSON.stringify({
        tabs: [
          { id: 'g_alpha', kind: 'plugin-view', state: { instanceId: 'alpha' } },
          {
            id: legacyCindyId,
            kind: 'dispatched-task',
            state: { sessionId: 'legacy-cindy-exec', deviceId: null },
          },
          {
            id: legacyUnownedId,
            kind: 'dispatched-task',
            state: { sessionId: 'legacy-unowned-exec', deviceId: null },
          },
          {
            id: legacyDupId,
            kind: 'dispatched-task',
            state: { sessionId: 'legacy-dup-exec', deviceId: null },
          },
        ],
      }),
    );

    await migrateLegacyDispatchedTaskTabs(null);
    expect(getBucket('cindy-canonical').tabs.map((tab) => tab.state)).toEqual([
      null,
      { sessionId: 'legacy-cindy-exec', deviceId: null },
    ]);
    expect(getBucket('cindy-canonical').activeTabId).toBe(existingCindyTab.id);
    const migratedCindyTab = getBucket('cindy-canonical').tabs[1];
    expect(getTabGroup(migratedCindyTab.id)).toBe('left');
    expect(getTabGroup(legacyCindyId)).toBe('right');
    expect(getBucket('work-canonical').tabs).toHaveLength(1);
    expect(JSON.parse(window.localStorage.getItem(storageKey)!).tabs).toEqual([
      { id: 'g_alpha', kind: 'plugin-view', state: { instanceId: 'alpha' } },
      {
        id: legacyUnownedId,
        kind: 'dispatched-task',
        state: { sessionId: 'legacy-unowned-exec', deviceId: null },
      },
    ]);

    await migrateLegacyDispatchedTaskTabs('fallback-chat');
    expect(getBucket('fallback-chat').tabs.map((tab) => tab.state)).toEqual([
      { sessionId: 'legacy-unowned-exec', deviceId: null },
    ]);
    expect(JSON.parse(window.localStorage.getItem(storageKey)!).tabs).toEqual([
      { id: 'g_alpha', kind: 'plugin-view', state: { instanceId: 'alpha' } },
    ]);
    expect(getGlobalTabs().map((tab) => tab.id)).toEqual(['g_alpha']);

    await migrateLegacyDispatchedTaskTabs('fallback-chat');
    expect(getBucket('fallback-chat').tabs).toHaveLength(1);
  });
});
