// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import type { SessionStatusInfo } from '@/lib/makerChatStore';
import { __resetAgentIslandActivityForTests } from '@/state/agentIslandActivity';
import type { AgentIslandSessionActivity } from '../../../../shared/agentIsland';
import type { AgentBotActivityArchiveRequest, AgentBotActivityArchiveResult, AgentBotActivityItem, AgentBotActivityQuery } from '../../../../shared/agentBotActivities';
import type { BotChatIdentity } from '../BotSessionContentHeader';
import { clearAgentBotActivityTarget, readAgentBotActivityTarget } from '../agentBotActivityTarget';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { __resetGlobalTabsForTest, getGlobalTabs } from '@/features/right-sidebar/globalTabs';
import { __resetTabGroupsForTest, getGroupActiveTabId } from '@/features/right-sidebar/tabGroups';
import * as openBotGlanceTabModule from '@/features/right-sidebar/lib/openBotGlanceTab';
import type { RightSidebarHostBridge } from '@/features/right-sidebar/lib/rightSidebarHostContext';

const h = vi.hoisted(() => ({
  navigate: vi.fn(),
  insert: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
  local: [] as Array<Record<string, unknown>>,
  remote: [] as Array<Record<string, unknown>>,
  delegations: [] as Array<Record<string, unknown>>,
  send: vi.fn(async () => true),
  sessions: [] as Array<Record<string, unknown>>,
  remoteSessions: [] as Array<Record<string, unknown>>,
  refs: [] as Array<Record<string, unknown>>,
  schedules: [] as Array<Record<string, unknown>>,
  remoteScheduleBindings: new Map<string, Array<Record<string, unknown>>>(),
  statuses: new Map(),
  attention: new Map(),
  running: new Map<string, Partial<SessionStatusInfo>>(),
  runningListeners: new Set<() => void>(),
  localActivityListener: undefined as ((activity: AgentIslandSessionActivity[]) => void) | undefined,
  paused: new Set<string>(),
  recovering: new Set<string>(),
  registerPrConsumer: vi.fn(() => () => undefined),
  scopes: [] as Array<Record<string, unknown>>,
  pin: vi.fn(),
  openExternal: vi.fn(),
  homeTargets: [] as Array<Record<string, unknown>>,
  listActivities: vi.fn<(query: AgentBotActivityQuery) => Promise<AgentBotActivityItem[]>>(),
  listArchived: vi.fn<(query: AgentBotActivityQuery) => Promise<AgentBotActivityItem[]>>(),
  changeArchive: vi.fn<(request: AgentBotActivityArchiveRequest) => Promise<AgentBotActivityArchiveResult>>(),
  activityListeners: new Set<(event: { botId: string; archiveChanged?: true }) => void>(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown> | string) =>
      options && typeof options === 'object' && 'count' in options ? `${key}:${String(options.count)}`
        : options && typeof options === 'object' && 'phase' in options ? `${key}:${String(options.phase)}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => h.navigate }));
vi.mock('@/lib/toast', () => ({ toast: { info: h.toastInfo, error: h.toastError } }));
vi.mock('@/lib/orcaSessionIdentity', () => ({ resolveSessionRoute: async (id: string) => `/cc-agent/${id}` }));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    sendMessage: h.send,
    subscribeAll: (listener: () => void) => {
      h.runningListeners.add(listener);
      return () => h.runningListeners.delete(listener);
    },
    getRunningSnapshot: () => h.running,
    hasPausedQueue: (id: string) => h.paused.has(id),
    hasSessionRecoveryPending: (id: string) => h.recovering.has(id),
  },
}));
vi.mock('@/lib/sessionService', () => ({
  get: async (id: string) => ({ id, model: 'm', effort: 'high', permissionMode: 'auto', workingDir: '/w' }),
}));
vi.mock('../useBotWorkspaceData', () => ({
  useBotWorkspaceData: () => ({ allTasks: h.sessions.map(session => ({ session, bucket: 'working' })) }),
}));
vi.mock('../BotAvatar', () => ({ BotAvatar: () => <span data-testid="bot-avatar" /> }));
vi.mock('../BotHomeComputerSetting', () => ({
  HomeSwitchConfirm: () => null,
  useCompanionHomeSwitch: () => ({
    home: 'local', homeName: 'This computer', choices: { mode: 'ready', targets: h.homeTargets },
    choicesFailed: false, movable: true, load: vi.fn(), targetName: (target: { name: string }) => target.name,
    setError: vi.fn(), setPending: vi.fn(),
  }),
}));
vi.mock('../botStore', () => ({ hasLoadedBotProfiles: () => true, ensureBotProfilesLoaded: async () => h.local, useBotProfiles: () => h.local, useBotUnreadCounts: () => ({}) }));
vi.mock('../useRemoteBots', () => ({ readRemoteBots: () => h.remote, useRemoteBots: () => h.remote, useRemoteCindyIds: () => new Set<string>() }));
vi.mock('@/features/device-link/refreshRemoteSessions', () => ({ refreshRemoteDeviceSessions: async () => 'done' }));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({ sessions: h.sessions }) }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => h.remoteSessions,
  useRemoteSessionScheduleBindings: (deviceId: string, sessionId: string) =>
    h.remoteScheduleBindings.get(JSON.stringify([deviceId, sessionId])) ?? [],
  remoteProjectsStore: { getSessionDeviceId: (id: string) => h.remoteSessions.find(task => task.id === id)?.deviceLinkDeviceId,
    getDeviceSessions: () => h.remoteSessions, pinSessionOrigin: h.pin },
}));
vi.mock('../botFollowScopes', async importOriginal => {
  const actual = await importOriginal<typeof import('../botFollowScopes')>();
  return { ...actual, useTaskCreatorIndex: () => new Map(h.scopes.map(scope =>
    [JSON.stringify(scope.folder ? ['project', scope.deviceId ?? null, scope.folder] : [scope.deviceId ?? null, scope.sessionId]),
      new Set([JSON.stringify([null, 'bot-1'])])])) };
});
vi.mock('@/lib/sessionAttentionStore', () => ({ useSessionAttentionKind: (id: string) => h.attention.get(id) }));
vi.mock('@/features/scheduler/lib/schedulesStore', () => ({
  useSchedulesSnapshot: () => h.schedules,
  useSchedulesError: () => null,
  schedulesStore: { ensure: async () => h.schedules },
}));
vi.mock('@/contexts/PrRefsContext', () => ({
  usePrActions: () => ({ registerPrConsumer: h.registerPrConsumer }),
  usePrRefsForSessions: (ids: string[]) => h.refs.filter(ref => ids.includes(ref.sessionId as string)),
  usePrRefsForTarget: (id: string, deviceId?: string) =>
    h.refs.filter(ref => ref.sessionId === id && ref.deviceId === deviceId),
  usePrStatuses: () => ({ statuses: h.statuses, successfulStatuses: new Map() }),
}));
vi.mock('../botDelegationHistory', () => ({ useBotDelegationRecords: () => h.delegations }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [{ deviceId: 'self', name: 'Mac-Studio', isSelf: true }],
}));

const { BotGlanceButton } = await import('../BotGlancePopover');

const openPath = vi.fn(async () => ({ ok: true }));

beforeEach(() => {
  h.sessions = []; h.remoteSessions = []; h.refs = []; h.scopes = []; h.statuses.clear(); h.attention.clear();
  h.running = new Map();
  h.paused.clear();
  h.recovering.clear();
  __resetAgentIslandActivityForTests();
  clearRemoteSessionActivity();
  h.local = [];
  h.remote = [];
  h.delegations = [];
  h.homeTargets = [];
  h.schedules = [];
  h.remoteScheduleBindings.clear();
  h.listActivities.mockReset().mockResolvedValue([]);
  h.listArchived.mockReset().mockResolvedValue([]);
  h.changeArchive.mockReset();
  h.activityListeners.clear();
  window.localStorage.clear();
  _resetStore();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    localDb: {
      bots: { workbench: { followScopes: async () => h.scopes } },
      messages: { onCreated: () => () => undefined, onDeleted: () => () => undefined },
    },
    maker: {
      onBotWorkbenchChanged: () => () => undefined,
      onBuddyActivityChanged: (listener: (event: { botId: string; archiveChanged?: true }) => void) => {
        h.activityListeners.add(listener);
        return () => h.activityListeners.delete(listener);
      },
      onInteractionRequest: () => () => undefined,
      onInteractionDismissed: () => () => undefined,
      listAgentBotActivities: (query: AgentBotActivityQuery) => query.archived ? h.listArchived(query) : h.listActivities(query),
      changeAgentBotActivityArchive: h.changeArchive,
    },
    deviceLink: { invoke: vi.fn(), onRemotePush: () => () => undefined },
    agentIsland: {
      onSessionActivity: (listener: (activity: AgentIslandSessionActivity[]) => void) => {
        h.localActivityListener = listener;
        return () => undefined;
      },
    },
    openPath,
    openExternal: h.openExternal,
  };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const bot = { id: 'bot-1', name: '葫芦', sessionId: 's1' };

async function openGlance(target: BotChatIdentity = bot) {
  render(<BotGlanceButton bot={target} cloudHome={false} />);
  fireEvent.click(screen.getByTestId('bot-glance-button'));
  if (target.workMode === 'agent-duplex' && !target.deviceId && target.canonicalChat) fireEvent.click(await screen.findByText('bots.activity.viewAll'));
  return screen.findByTestId('bot-glance-popover');
}

describe('BotGlanceButton', () => {
  const agentBot = { ...bot, sessionId: 'duplex-session', canonicalChat: true, workMode: 'agent-duplex' } as const;
  const activity = (number: number, state: AgentBotActivityItem['state'] = 'completed'): AgentBotActivityItem => ({
    rootId: `root-${number}`, title: `Activity ${number}`, sessionId: null, updatedAt: 100 - number,
    state, canSupplement: state === 'waiting', projects: [],
  });

  it('opens a selected regular partner task in the existing panel and keeps full management accessible', async () => {
    h.sessions = [{ id: 'one', title: 'Daily digest' }, { id: 'two', title: 'Run checks' }];
    const host = { isCollapsed: () => false, setSessionId: vi.fn(), setWorkdir: vi.fn(), setAvailable: vi.fn() };
    render(<BotGlanceButton bot={bot} cloudHome={false} rightSidebarHost={host} />);
    const trigger = screen.getByTestId('bot-glance-button');
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText('Run checks'));
    await waitFor(() => expect(getBucket(bot.sessionId).tabs).toMatchObject([
      { kind: 'bot-glance', state: { selectedTaskId: 'two' } },
    ]));
    fireEvent.click(trigger);
    expect((await screen.findByText('Run checks')).closest('button')?.getAttribute('aria-current')).toBe('true');
    fireEvent.click(screen.getByText('bots.activity.viewAll'));
    await waitFor(() => expect(getBucket(bot.sessionId).tabs).toMatchObject([
      { kind: 'bot-glance', state: { selectedTaskId: null } },
    ]));
  });

  it('filters and switches activities only on selection, retaining the current choice in a single tab', async () => {
    h.listActivities.mockResolvedValue([activity(1), activity(2, 'running')]);
    render(<BotGlanceButton bot={agentBot} cloudHome={false} />);
    const trigger = screen.getByTestId('bot-glance-button');
    fireEvent.click(trigger);
    const row = await screen.findByText('Activity 1');
    fireEvent.pointerEnter(row);
    expect(getBucket(agentBot.sessionId).tabs).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('bots.activity.search'), { target: { value: 'activity 2' } });
    expect(screen.queryByText('Activity 1')).toBeNull();
    fireEvent.click(screen.getByText('Activity 2'));
    await waitFor(() => expect(getBucket(agentBot.sessionId).tabs).toHaveLength(1));
    fireEvent.click(trigger);
    expect((await screen.findByText('Activity 2')).closest('button')?.getAttribute('aria-current')).toBe('true');
    fireEvent.click(screen.getByText('Activity 1'));
    await waitFor(() => expect(getBucket(agentBot.sessionId).tabs).toMatchObject([{ state: { rootClientId: 'root-1' } }]));
  });

  it('keeps receipts under review visible without counting them as running or awaiting user input', async () => {
    h.listActivities.mockResolvedValue([activity(1, 'reviewing')]);
    const card = await openGlance(agentBot);
    expect(await within(card).findByText('bots.activity.phase.reviewing')).toBeTruthy();
    expect(screen.getByTestId('bot-glance-button').querySelector('[data-agent-activity-badge]')).toBeNull();
  });

  it('pages the whole activity list in groups of five without repeating linked tasks', async () => {
    const linked = { id: 'linked', title: 'Activity project task', status: 'active', updatedAt: '2026-11-01T10:00:00Z' };
    h.sessions = [linked, { ...linked, id: 'ordinary', title: 'Separate recent task' }];
    h.scopes = [{ sessionId: 'linked' }, { sessionId: 'ordinary' }];
    const waiting: AgentBotActivityItem = { ...activity(2, 'waiting'), projects: [
      { id: 'project', title: linked.title, phase: 'waiting', sessionId: linked.id, progress: null, workbenchUrl: null, revision: 1 },
    ] };
    h.listActivities.mockResolvedValueOnce([activity(1, 'running'), waiting, ...Array.from({ length: 13 }, (_, i) => activity(i + 3))]);
    const card = await openGlance(agentBot);
    await screen.findByText('Activity 2');
    const items = Array.from(card.querySelectorAll<HTMLElement>('[data-agent-activity-state]'));
    expect(items.map(row => row.querySelector('button')?.textContent)).toEqual([
      'Activity 2bots.activity.phase.waiting1', 'Activity 1bots.activity.phase.working',
      'Activity 3bots.activity.phase.completed', 'Activity 4bots.activity.phase.completed', 'Activity 5bots.activity.phase.completed',
    ]);
    expect(within(items[0]).getByRole('img', { name: 'bots.activity.executionSessionCount:1' }).textContent).toBe('1');
    expect(screen.getByTestId('bot-glance-button').getAttribute('aria-label')).toContain('bots.duplex.active:2');
    expect(screen.getByTestId('bot-glance-button').querySelector('[data-agent-activity-badge="waiting"]')).toBeTruthy();
    expect(within(card).queryByText(linked.title)).toBeNull();
    expect(within(card).getByText('Separate recent task')).toBeTruthy();

    const list = within(card).getByTestId('bot-glance-activity-list');
    const count = () => list.querySelectorAll('[data-agent-activity-state]').length;
    const more = () => within(card).queryByRole('button', { name: 'bots.glance.showMore', expanded: false });
    const less = () => within(card).queryByRole('button', { name: 'bots.glance.showLess', expanded: true });
    expect(count()).toBe(5);
    expect(less()).toBeNull();
    expect(more()?.querySelector('svg')?.classList.contains('rotate-180')).toBe(false);
    fireEvent.click(more()!);
    expect(count()).toBe(10);
    const footer = less()!.parentElement;
    expect(more()?.parentElement).toBe(footer);
    expect(less()?.querySelector('svg')?.classList.contains('rotate-180')).toBe(true);
    expect(footer?.previousElementSibling).toBe(list);
    expect(list.classList.contains('overflow-y-auto')).toBe(false);
    fireEvent.click(more()!);
    expect(count()).toBe(15);
    expect(more()).toBeNull();
    expect(list.classList.contains('overflow-y-auto')).toBe(true);
    expect(list.classList.contains('max-h-80')).toBe(true);
    list.scrollTop = 48;
    fireEvent.click(less()!);
    expect(count()).toBe(5);
    expect(less()).toBeNull();
    expect(list.scrollTop).toBe(0);
    expect(h.listActivities).toHaveBeenCalledTimes(1);
    fireEvent.click(within(card).getByText('bots.duplex.supplement'));
    await waitFor(() => expect(screen.queryByTestId('bot-glance-popover')).toBeNull());
    const target = readAgentBotActivityTarget(agentBot.sessionId);
    expect(target).toMatchObject({ rootId: 'root-2', title: 'Activity 2' });
    if (target) clearAgentBotActivityTarget(target);
  });

  it('keeps all active rows above the preview limit, fills a partial page once and reuses the cache', async () => {
    const active = Array.from({ length: 8 }, (_, i) => activity(i + 1, 'running'));
    const first = [...active, ...Array.from({ length: 32 }, (_, i) => activity(i + 9))];
    let resolvePage!: (rows: AgentBotActivityItem[]) => void;
    const nextPage = new Promise<AgentBotActivityItem[]>(resolve => { resolvePage = resolve; });
    h.listActivities.mockResolvedValueOnce(first).mockReturnValueOnce(nextPage);
    const card = within(await openGlance(agentBot));
    await card.findByText('Activity 8');
    const list = card.getByTestId('bot-glance-activity-list');
    const count = () => list.querySelectorAll('[data-agent-activity-state]').length;
    const clickMore = () => fireEvent.click(card.getByRole('button', { name: 'bots.glance.showMore' }));
    expect(count()).toBe(8);
    expect(list.querySelectorAll('[data-agent-activity-state="running"]')).toHaveLength(8);
    expect(card.queryByText('Activity 9')).toBeNull();
    for (let end = 13; end <= 38; end += 5) {
      clickMore();
      expect(count()).toBe(end);
    }
    expect(h.listActivities).toHaveBeenCalledTimes(1);
    clickMore();
    expect(h.listActivities).toHaveBeenLastCalledWith({ sessionId: agentBot.sessionId, olderThan: { rootId: 'root-40', updatedAt: 60 } });
    const loading = card.getByRole<HTMLButtonElement>('button', { name: 'bots.activity.loading' });
    expect(loading.disabled).toBe(true);
    fireEvent.click(loading);
    expect(h.listActivities).toHaveBeenCalledTimes(2);
    expect(count()).toBe(38);
    await act(async () => resolvePage([activity(41), activity(42), activity(43), activity(44)]));
    expect(count()).toBe(43);
    expect(card.getByText('Activity 41')).toBeTruthy();
    clickMore();
    expect(count()).toBe(44);
    expect(card.queryByRole('button', { name: 'bots.glance.showMore' })).toBeNull();
    fireEvent.click(card.getByRole('button', { name: 'bots.glance.showLess' }));
    expect(count()).toBe(8);
    for (let end = 13; end <= 48; end += 5) clickMore();
    expect(count()).toBe(44);
    expect(h.listActivities).toHaveBeenCalledTimes(2);
  });

  it('closes the card and opens the existing right activity tab when selecting a row', async () => {
    h.listActivities.mockResolvedValue([activity(3)]);
    await openGlance(agentBot);
    fireEvent.click(await screen.findByText('Activity 3'));
    await waitFor(() => expect(getBucket(agentBot.sessionId).tabs).toEqual([
      expect.objectContaining({ kind: 'dm-thread', state: expect.objectContaining({ rootClientId: 'root-3', activity: true }) }),
    ]));
    expect(screen.queryByTestId('bot-glance-popover')).toBeNull();
  });

  it('archives and restores an old activity without a session and opens the original tab from history', async () => {
    const old = { ...activity(3), title: 'Historical check', canSupplement: true };
    const waiting = activity(4, 'waiting');
    const running = activity(5, 'running');
    let archived = false;
    h.listActivities.mockImplementation(async () => [waiting, running, ...(archived ? [] : [old])]);
    h.listArchived.mockImplementation(async () => archived ? [{ ...old, archivedAt: 200 }] : []);
    h.changeArchive.mockImplementation(async request => {
      archived = request.action === 'archive';
      for (const listener of [...h.activityListeners]) listener({ botId: agentBot.id, archiveChanged: true });
      return 'ok';
    });
    const card = within(await openGlance(agentBot));
    const recent = () => within(card.getByTestId('bot-glance-activity-list'));
    fireEvent.click(await recent().findByRole('button', { name: 'bots.activity.archive' }));
    expect(h.changeArchive).toHaveBeenLastCalledWith({
      sessionId: agentBot.sessionId, rootId: old.rootId, action: 'archive', updatedAt: old.updatedAt,
    });
    await waitFor(() => expect(recent().queryByText(old.title)).toBeNull());
    expect(recent().queryByRole('button', { name: 'bots.activity.archive' })).toBeNull();
    fireEvent.click(card.getByRole('button', { name: 'bots.activity.archiveHistory' }));
    const archivedList = within(card.getByTestId('bot-glance-archived-activity-list'));
    const archivedRow = (await archivedList.findByText(old.title)).closest<HTMLElement>('[data-agent-activity-state]')!;
    expect(archivedRow.getAttribute('data-agent-activity-archived')).toBe('true');
    expect(archivedRow.getAttribute('data-agent-activity-state')).toBe('completed');
    expect(within(archivedRow).getByText('bots.activity.archived').getAttribute('aria-label'))
      .toBe('bots.activity.archivedStatusDetail:bots.activity.phase.completed');
    expect(within(archivedRow).queryByText('bots.activity.phase.completed')).toBeNull();
    fireEvent.click(within(archivedRow).getByText(old.title));
    await waitFor(() => expect(getBucket(agentBot.sessionId).tabs).toEqual([
      expect.objectContaining({ kind: 'dm-thread', state: expect.objectContaining({ rootClientId: old.rootId, activity: true }) }),
    ]));
    fireEvent.click(screen.getByTestId('bot-glance-button'));
    fireEvent.click(await screen.findByText('bots.activity.viewAll'));
    const reopened = within(await screen.findByTestId('bot-glance-popover'));
    fireEvent.click(await reopened.findByRole('button', { name: 'bots.activity.restore' }));
    expect(h.changeArchive).toHaveBeenLastCalledWith({ sessionId: agentBot.sessionId, rootId: old.rootId, action: 'restore' });
    expect(await within(reopened.getByTestId('bot-glance-activity-list')).findByText(old.title)).toBeTruthy();
    expect(await reopened.findByText('bots.activity.archiveEmpty')).toBeTruthy();
  });

  it('shows archived as primary status in archive history while keeping historical status inspectable', async () => {
    const failedHistory: AgentBotActivityItem = {
      ...activity(1, 'failed'),
      title: 'Activity with missing receipt',
      canSupplement: true,
      archivedAt: 300,
      executionSessionCount: 3,
      projects: [
        { id: 'p-ok-1', kind: 'query', title: 'Inspect', phase: 'completed', progress: null, sessionId: 's-1', workbenchUrl: null, revision: 1 },
        { id: 'p-missing', kind: 'project', title: 'Initial delivery', phase: 'failed', progress: 'bots.activity.missingReceipt', sessionId: 's-2', workbenchUrl: null, revision: 17 },
        { id: 'p-ok-2', kind: 'project', title: 'UI polish', phase: 'completed', progress: null, sessionId: 's-3', workbenchUrl: null, revision: 9 },
      ],
    };
    const runningArchived: AgentBotActivityItem = {
      ...activity(2, 'running'),
      title: 'Manually archived while running',
      canSupplement: true,
      archivedAt: 250,
    };
    const completedArchived: AgentBotActivityItem = {
      ...activity(3, 'completed'),
      title: 'Completed archived activity',
      canSupplement: true,
      archivedAt: 200,
    };
    let restored = false;
    h.listActivities.mockImplementation(async () => restored ? [{ ...failedHistory, archivedAt: undefined }] : []);
    h.listArchived.mockImplementation(async () => restored
      ? [runningArchived, completedArchived]
      : [failedHistory, runningArchived, completedArchived]);
    h.changeArchive.mockImplementation(async request => {
      if (request.action === 'restore' && request.rootId === failedHistory.rootId) restored = true;
      for (const listener of [...h.activityListeners]) listener({ botId: agentBot.id, archiveChanged: true });
      return 'ok';
    });

    const card = within(await openGlance(agentBot));
    fireEvent.click(card.getByRole('button', { name: 'bots.activity.archiveHistory' }));
    const archivedList = within(card.getByTestId('bot-glance-archived-activity-list'));

    const failedRow = (await archivedList.findByText(failedHistory.title)).closest<HTMLElement>('[data-agent-activity-state]')!;
    expect(failedRow.getAttribute('data-agent-activity-archived')).toBe('true');
    expect(failedRow.getAttribute('data-agent-activity-state')).toBe('failed');
    const failedStatus = within(failedRow).getByText('bots.activity.archived');
    expect(failedStatus.getAttribute('aria-label')).toBe('bots.activity.archivedStatusDetail:bots.activity.phase.failed');
    expect(within(failedRow).queryByText('bots.activity.phase.failed')).toBeNull();
    expect(within(failedRow).queryByText('bots.activity.phase.completed')).toBeNull();
    expect(within(failedRow).getByRole('img', { name: 'bots.activity.executionSessionCount:3' }).textContent).toBe('3');
    expect(within(failedRow).getByRole('button', { name: 'bots.activity.restore' })).toBeTruthy();

    const runningRow = archivedList.getByText(runningArchived.title).closest<HTMLElement>('[data-agent-activity-state]')!;
    expect(runningRow.getAttribute('data-agent-activity-archived')).toBe('true');
    expect(runningRow.getAttribute('data-agent-activity-state')).toBe('running');
    expect(within(runningRow).getByText('bots.activity.archived').getAttribute('aria-label'))
      .toBe('bots.activity.archivedStatusDetail:bots.activity.phase.working');
    expect(within(runningRow).queryByText('bots.activity.phase.working')).toBeNull();

    const completedRow = archivedList.getByText(completedArchived.title).closest<HTMLElement>('[data-agent-activity-state]')!;
    expect(completedRow.getAttribute('data-agent-activity-archived')).toBe('true');
    expect(completedRow.getAttribute('data-agent-activity-state')).toBe('completed');
    expect(within(completedRow).getByText('bots.activity.archived').getAttribute('aria-label'))
      .toBe('bots.activity.archivedStatusDetail:bots.activity.phase.completed');

    fireEvent.click(within(failedRow).getByRole('button', { name: 'bots.activity.restore' }));
    const activeList = within(card.getByTestId('bot-glance-activity-list'));
    const restoredRow = (await activeList.findByText(failedHistory.title)).closest<HTMLElement>('[data-agent-activity-state]')!;
    expect(restoredRow.getAttribute('data-agent-activity-archived')).toBeNull();
    expect(restoredRow.getAttribute('data-agent-activity-state')).toBe('failed');
    expect(within(restoredRow).getByText('bots.activity.phase.failed')).toBeTruthy();
  });

  it('skips local activity reads for an Agent Bot on another computer', async () => {
    const card = await openGlance({ ...agentBot, deviceId: 'mini' });
    expect(within(card).queryByText('bots.activity.title')).toBeNull();
    expect(h.listActivities).not.toHaveBeenCalled();
    expect(h.listArchived).not.toHaveBeenCalled();
  });

  it('shows a numeric execution badge with an accessible count for project and query tasks', async () => {
    const mixed: AgentBotActivityItem = {
      ...activity(1, 'running'),
      executionSessionCount: 2,
      projects: [
        { id: 'p1', kind: 'project', title: 'Fix bug', phase: 'working', progress: null, sessionId: 's-p1', workbenchUrl: null, revision: 1 },
        { id: 'q1', kind: 'query', title: 'Inspect docs', phase: 'completed', progress: null, sessionId: 's-q1', workbenchUrl: null, revision: 2 },
      ],
    };
    const zero: AgentBotActivityItem = { ...activity(2, 'completed'), executionSessionCount: 0, projects: [] };
    h.listActivities.mockResolvedValue([mixed, zero]);
    const card = await openGlance(agentBot);
    const label = 'bots.activity.executionSessionCount:2';
    const counted = await within(card).findByRole('button', { name: /^Activity 1\s*bots\.activity\.phase\.working\s*bots\.activity\.executionSessionCount:2$/ });
    const badge = within(counted).getByRole('img', { name: label });
    expect(badge.textContent).toBe('2');
    expect(badge.getAttribute('title')).toBe(label);
    const uncounted = within(card).getByRole('button', { name: /^Activity 2\s*bots\.activity\.phase\.completed$/ });
    expect(within(uncounted).queryByRole('img')).toBeNull();
    expect(within(card).queryByRole('button', { name: 'bots.glance.showMore' })).toBeNull();
    expect(within(card).queryByRole('button', { name: 'bots.glance.showLess' })).toBeNull();
  });

  it('opens the correct task host, reads existing attention and deduplicates true PR outputs', async () => {
    const a = { id: 'task-a', title: 'Session title A', projectDir: '/tmp/owners/owner-a/bots/bot-1/workspace', workspaceKind: 'project', status: 'active', updatedAt: '2026-10-28T10:00:00Z' };
    const b = { id: 'task-b', title: 'Session title B', status: 'archived', updatedAt: '2026-10-28T09:00:00Z', deviceLinkDeviceId: 'mini', deviceLinkDeviceName: 'Mac mini' };
    h.sessions = [a, { ...a, id: 'unrelated', title: 'Unrelated', projectDir: null }]; h.remoteSessions = [b];
    h.scopes = [{ folder: 'bot-1' }, { sessionId: b.id, deviceId: 'mini' }];
    h.attention.set(a.id, 'done'); h.attention.set(b.id, 'error');
    h.refs = [a,b].map((task, i) => ({ id: String(i), sessionId: task.id, owner: 'makecindy', repo: 'cindy', prNumber: 123, lastSeenAt: 2-i }));
    h.statuses.set('github:github.com/makecindy/cindy#123', { ok: true, status: 'merged', title: 'Actual PR title' });
    await openGlance();
    expect(screen.getAllByTestId('bot-glance-task')).toHaveLength(1);
    expect(screen.queryByText('Session title B')).toBeNull();
    expect(screen.queryByText('Unrelated')).toBeNull();
    expect(screen.getAllByLabelText('bots.glance.unread')).toHaveLength(1);
    expect(screen.getAllByTestId('bot-glance-pr')).toHaveLength(1);
    expect(screen.getByText('Actual PR title')).toBeTruthy();
    fireEvent.click(screen.getByTestId('bot-glance-pr'));
    expect(h.openExternal).toHaveBeenCalledWith('https://github.com/makecindy/cindy/pull/123');
    fireEvent.click(screen.getByText('bots.historyTitle'));
    fireEvent.click(screen.getByText('Session title B'));
    await waitFor(() => expect(getBucket(bot.sessionId).tabs).toEqual([
      expect.objectContaining({ kind: 'dispatched-task', state: { sessionId: 'task-b', deviceId: 'mini' } }),
    ]));
    expect(getGlobalTabs()).toEqual([]);
    const tabB = getBucket(bot.sessionId).tabs[0];
    expect(getBucket(bot.sessionId).activeTabId).toBe(tabB.id);
    expect(getGroupActiveTabId('right', bot.sessionId)).toBe(tabB.id);
    expect(h.navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('bot-glance-button'));
    fireEvent.click(await screen.findByText('Session title A'));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/cc-agent/task-a'));

  });

  it('finds a persisted dispatch without a scope row only for its actual creator device and supports multiple dispatched tabs per partner', async () => {
    const task = { id: 'dispatched', title: 'Direct dispatch', status: 'active',
      projectDir: '/tmp/owners/owner-a/bots/other/workspace', workspaceKind: 'project',
      createdBySession: { kind: 'session', sessionId: 'start', botId: 'bot-1' } };
    const second = { id: 'dispatched-2', title: 'Second dispatch', status: 'active',
      projectDir: '/tmp/owners/owner-a/bots/other/workspace', workspaceKind: 'project',
      createdBySession: { kind: 'session', sessionId: 'start', botId: 'bot-1' } };
    h.sessions = [task, second, { ...task, id: 'remote-dispatch', title: 'Different bot', createdBySession: {
      ...task.createdBySession, sessionId: 'different-peer::start', deviceId: 'different-peer',
    } }];
    await openGlance();
    expect(screen.queryByText('Different bot')).toBeNull();
    fireEvent.click(screen.getByText('Direct dispatch'));
    await waitFor(() => expect(getBucket(bot.sessionId).tabs.map(tab => tab.state)).toEqual([
      { sessionId: 'dispatched', deviceId: null },
    ]));
    expect(getGlobalTabs()).toEqual([]);
    expect(h.navigate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('bot-glance-button'));
    fireEvent.click(await screen.findByText('Second dispatch'));
    await waitFor(() => expect(getBucket(bot.sessionId).tabs.map(tab => tab.state)).toEqual([
      { sessionId: 'dispatched', deviceId: null },
      { sessionId: 'dispatched-2', deviceId: null },
    ]));
    expect(getBucket('other-partner-session').tabs).toEqual([]);
  });

  it('shows PR follow-up only for an active matching PR on the exact execution device', async () => {
    const task = (id: string, title: string) => ({ id, title, status: 'active', updatedAt: '2026-10-29T12:00:00Z' });
    const remote = { ...task('active', 'Same ID on Mac mini'), deviceLinkDeviceId: 'mini', deviceLinkConnectionStatus: 'connected' };
    h.sessions = [
      task('active', 'Active follow-up'), task('paused', 'Paused follow-up'), task('stopped', 'Stopped follow-up'),
      task('linked', 'Link only'), task('other', 'Different PR follow-up'),
    ];
    h.remoteSessions = [
      remote,
      { ...remote, id: 'peer-follow', title: 'Confirmed peer follow-up' },
      { ...remote, id: 'offline-follow', title: 'Offline peer', deviceLinkConnectionStatus: 'disconnected' },
      { ...remote, id: 'unknown-follow', title: 'Unverified peer schedule' },
    ];
    h.scopes = [...h.sessions.map(session => ({ sessionId: session.id })),
      ...h.remoteSessions.map(session => ({ sessionId: session.id, deviceId: 'mini' }))];
    const ref = { owner: 'sample', repo: 'project', prNumber: 9, lastSeenAt: 1 };
    h.refs = [
      ...h.sessions.map(session => ({ ...ref, sessionId: session.id })),
      ...h.remoteSessions.slice(1).map(session => ({ ...ref, sessionId: session.id, deviceId: 'mini' })),
    ];
    h.schedules = ['active', 'paused', 'stopped', 'other'].map(id => ({
      id, status: id === 'paused' ? 'paused' : id === 'stopped' ? 'expired' : 'active', targetSessionId: id,
      cronExpr: '', manual: true, recurring: true,
      prTrigger: { url: 'https://github.com/sample/project/pull/' + (id === 'other' ? 10 : 9), change: 'any' },
    }));
    for (const id of ['active', 'peer-follow', 'offline-follow']) {
      h.remoteScheduleBindings.set(JSON.stringify(['mini', id]), [
        { id: 'remote-follow', status: 'active', prFollowKeys: ['github:github.com/sample/project#9'] },
      ]);
    }

    await openGlance();
    fireEvent.click(screen.getByText('bots.glance.showMore'));
    const hasBadge = (title: string) => screen.getByText(title).closest('button')?.textContent?.includes('bots.glance.followingPr');
    expect(hasBadge('Active follow-up')).toBe(true);
    expect(hasBadge('Confirmed peer follow-up')).toBe(true);
    expect(screen.queryAllByRole('img', { name: 'ccAgent.sidebar.status.running' })).toHaveLength(0);
    for (const title of ['Paused follow-up', 'Stopped follow-up', 'Link only', 'Different PR follow-up',
      'Same ID on Mac mini', 'Offline peer', 'Unverified peer schedule']) {
      expect(hasBadge(title)).toBe(false);
    }
  });

  it('promotes live dispatched tasks before both caps and restores recency as work stops', async () => {
    const task = (id: string, title: string, updatedAt = '2026-10-29T10:00:00Z') => ({
      id, title, updatedAt, status: 'active',
    });
    const creator = { kind: 'session', sessionId: 's1', botId: 'bot-1' };
    const remote = (id: string, title: string, deviceId = 'mini', online = true) => ({
      ...task(id, title, '2026-10-29T08:00:00Z'),
      deviceLinkDeviceId: deviceId,
      deviceLinkConnectionStatus: online ? 'connected' : 'disconnected',
    });
    const ordinary = Array.from({ length: 30 }, (_, index) => ({
      ...task(`ordinary-${index}`, `Ordinary ${index}`),
      projectDir: '/tmp/owners/owner-a/bots/bot-1/workspace',
      workspaceKind: 'project',
    }));
    h.sessions = [
      ...ordinary,
      { ...task('permission', 'Awaiting approval', '2026-10-29T09:30:00Z'), createdBySession: creator },
      { ...task('dispatch', 'Working here', '2026-10-29T09:00:00Z'), createdBySession: creator },
    ];
    h.remoteSessions = [
      remote('dispatch', 'Same ID on another computer', 'phone'),
      remote('peer', 'Working on Mac mini'),
      remote('offline', 'Disconnected computer', 'offline', false),
    ];
    h.scopes = [
      { folder: 'bot-1' },
      { sessionId: 'dispatch', deviceId: 'phone' },
      { sessionId: 'peer', deviceId: 'mini' },
      { sessionId: 'offline', deviceId: 'offline' },
    ];
    h.running = new Map([
      ['ordinary-0', { isRunning: true }],
      ['permission', { isRunning: true, hasPendingPermission: true }],
      ['dispatch', { isRunning: true }],
    ]);
    h.attention.set('dispatch', 'done');
    h.refs = [{ sessionId: 'dispatch', owner: 'sample', repo: 'project', prNumber: 9, lastSeenAt: 1 }];
    h.schedules = [{
      id: 'following', status: 'active', targetSessionId: 'dispatch',
      prTrigger: { url: 'https://github.com/sample/project/pull/9', change: 'any' },
    }];
    applyRemoteSessionActivity('mini', { sessionId: 'peer', phase: 'running' });
    applyRemoteSessionActivity('offline', { sessionId: 'offline', phase: 'running' });

    await openGlance();
    const rows = () => screen.getAllByTestId('bot-glance-task');
    const running = () => screen.queryAllByRole('img', { name: 'ccAgent.sidebar.status.running' })
      .map(icon => icon.closest('button')?.querySelector('[title]')?.textContent);
    expect(rows().slice(0, 3).map(row => row.querySelector('[title]')?.textContent)).toEqual([
      'Working here', 'Working on Mac mini', 'Ordinary 0',
    ]);
    expect(rows()).toHaveLength(5);
    expect(running()).toEqual(['Working here', 'Working on Mac mini']);
    expect(rows()[0].querySelector('[aria-label="bots.glance.unread"]')).toBeTruthy();
    expect(rows()[0].textContent).toContain('bots.glance.followingPr');
    fireEvent.click(screen.getByText('bots.glance.showMore'));
    expect(rows()).toHaveLength(30);
    expect(rows()[29].textContent).toBe('Ordinary 27');

    act(() => {
      h.running = new Map([...h.running].filter(([id]) => id !== 'dispatch'));
      h.runningListeners.forEach(listener => listener());
      applyRemoteSessionActivity('mini', { sessionId: 'peer', phase: 'needs-interaction' });
      applyRemoteSessionActivity('different-computer', { sessionId: 'dispatch', phase: 'running' });
    });
    expect(running()).toEqual([]);
    expect(rows()[0].textContent).toBe('Ordinary 0');
    expect(rows()[29].textContent).toBe('Ordinary 29');
  });

  it('uses live headless activity without treating paused, recovering or archived tasks as running', async () => {
    const ids = ['headless', 'paused', 'recovering', 'archived'];
    h.sessions = ids.map(id => ({
      id, title: id, status: id === 'archived' ? 'archived' : 'active',
      createdBySession: { kind: 'session', sessionId: 's1', botId: 'bot-1' },
    }));
    h.paused.add('paused');
    h.recovering.add('recovering');
    h.running = new Map([
      ['paused', { isRunning: true }],
      ['recovering', { isRunning: true }],
    ]);
    await openGlance();
    const hostSnapshots = ids.map(sessionId => ({
      sessionId,
      phase: 'running' as const,
      source: 'live' as const,
      compactDetail: '',
      currentActionSummary: null,
      attention: false,
      currentTurnActive: true,
      startedAtMs: null,
      lastActivityAtMs: null,
      workflow: null,
      turnGeneration: null,
      gracefulStopState: 'none' as const,
    }));
    act(() => h.localActivityListener?.(hostSnapshots));
    const running = () => screen.queryAllByRole('img', { name: 'ccAgent.sidebar.status.running' });
    expect(running()).toHaveLength(1);
    expect(running()[0].closest('button')?.textContent).toBe('headless');
    expect(h.registerPrConsumer).toHaveBeenCalledTimes(ids.length - 1);

    act(() => {
      h.paused.add('headless');
      h.runningListeners.forEach(listener => listener());
    });
    expect(running()).toHaveLength(0);
    act(() => {
      h.paused.delete('headless');
      h.runningListeners.forEach(listener => listener());
    });
    expect(running()).toHaveLength(1);

    act(() => h.localActivityListener?.(hostSnapshots.slice(1)));
    expect(running()).toHaveLength(0);
    expect(h.registerPrConsumer).toHaveBeenCalledTimes(ids.length - 1);
  });

  it('lists Cindy on each computer: this one first, online ones selectable, offline ones folded', async () => {
    const cindy = { id: 'cindy-default', name: 'Cindy', templateId: 'cindy', status: 'active', sessionId: 's1' };
    h.local = [cindy];
    h.remote = [
      { id: 'cindy-default', name: 'Cindy', deviceId: 'mini', deviceName: 'Mac-mini', online: true, sessionId: 'r1' },
      { id: 'cindy-default', name: 'Cindy', deviceId: 'mbp', deviceName: 'Chris-MBP', online: false, sessionId: 'r2' },
    ];
    await openGlance(cindy);
    const names = () => screen.getAllByTestId('bot-glance-computer').map((row) => row.textContent);
    expect(names()[0]).toContain('bots.glance.runningHere');
    expect(names().some((text) => text?.includes('Chris-MBP'))).toBe(false);
    fireEvent.click(screen.getByText('bots.glance.offlineCount:1'));
    expect(names().some((text) => text?.includes('Chris-MBP'))).toBe(true);
    fireEvent.click(screen.getByText('Mac-mini'));
    expect(h.navigate).toHaveBeenCalledWith(expect.stringContaining('mini'));
  });

  it.each([
    ['cloud-device-0123456789abcdef01234567', 'bots.cloud.projectUnavailableMeta'],
    ['old-laptop', 'bots.cloud.targetOutdatedMeta'],
  ])('shows the right limited-project hint for %s', async (deviceId, expected) => {
    h.homeTargets = [{ deviceId, name: 'Target computer', online: true, outdated: true }];
    render(<BotGlanceButton bot={bot} cloudHome />);
    fireEvent.click(screen.getByTestId('bot-glance-button'));
    const rows = await screen.findAllByTestId('bot-glance-computer');
    expect(rows.find(row => row.textContent?.includes('Target computer'))?.textContent).toContain(expected);
  });

  it("shows only this teammate's finished deliverables and opens them", async () => {
    h.delegations = [
      {
        id: 'd1', requestingBotId: 'bot-1', status: 'completed', title: 'Weekly report', childSessionId: 'c1',
        completedAt: Date.now(), updatedAt: Date.now(),
        artifacts: [
          { path: 'out/report.docx', absolutePath: '/w/out/report.docx', status: 'added' },
          { path: 'src/app.ts', absolutePath: '/w/src/app.ts', status: 'modified' },
          { path: 'old.pdf', absolutePath: '/w/old.pdf', status: 'deleted' },
        ],
      },
      { id: 'd2', requestingBotId: 'bot-1', status: 'failed', title: 'x', childSessionId: 'c2', completedAt: 1, updatedAt: 1,
        artifacts: [{ path: 'fail.pdf', absolutePath: '/w/fail.pdf', status: 'added' }] },
      { id: 'd3', requestingBotId: 'other', status: 'completed', title: 'y', childSessionId: 'c3', completedAt: 1, updatedAt: 1,
        artifacts: [{ path: 'theirs.pdf', absolutePath: '/w/theirs.pdf', status: 'added' }] },
    ];
    await openGlance();
    const outputs = screen.getAllByTestId('bot-glance-output');
    expect(outputs.map((row) => row.textContent)).toEqual([expect.stringContaining('report.docx')]);
    fireEvent.click(outputs[0]);
    await waitFor(() => expect(openPath).toHaveBeenCalledWith('/w/out/report.docx'));
  });

  it('mixes PRs and files by time with one shared show-more control', async () => {
    h.sessions = [{ id: 'task', title: 'Task', status: 'active' }];
    h.scopes = [{ sessionId: 'task' }];
    h.refs = [4, 2].map(at => ({ sessionId: 'task', owner: 'example', repo: 'app', prNumber: at, lastSeenAt: at }));
    for (const at of [4, 2]) h.statuses.set(`github:github.com/example/app#${at}`, { ok: true, status: 'merged', title: `PR title ${at}` });
    h.delegations = [3, 1].map(at => ({ id: `d${at}`, requestingBotId: 'bot-1', status: 'completed',
      title: 'Task', childSessionId: 'task', completedAt: at, updatedAt: at,
      artifacts: [{ path: `file-${at}.pdf`, absolutePath: `/w/file-${at}.pdf`, status: 'added' }] }));
    const popover = await openGlance();
    const rows = () => [...popover.querySelectorAll('[data-testid="bot-glance-pr"], [data-testid="bot-glance-output"]')]
      .map(row => row.querySelector('[title]')?.getAttribute('title'));
    expect(rows()).toEqual(['PR title 4', 'file-3.pdf', 'PR title 2']);
    expect(screen.getAllByText('bots.glance.showMore')).toHaveLength(1);
    fireEvent.click(screen.getByText('bots.glance.showMore'));
    expect(rows()).toEqual(['PR title 4', 'file-3.pdf', 'PR title 2', 'file-1.pdf']);
    fireEvent.click(screen.getByText('bots.glance.showLess'));
    expect(rows()).toHaveLength(3);
  });

  it('ensures an overview glance tab when switching partners with an open right sidebar, and skips when collapsed', async () => {
    const ensureSpy = vi.spyOn(openBotGlanceTabModule, 'ensureBotGlanceOverviewTab').mockResolvedValue(null);
    try {
      let collapsed = true;
      let detached = false;
      const listeners = new Set<() => void>();
      const host: RightSidebarHostBridge = {
        isCollapsed: () => collapsed,
        subscribeCollapsed: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        isDetached: () => detached,
        getVisibleTabId: () => null,
        subscribeVisibleTab: () => () => undefined,
        setAvailable: () => undefined,
        setSessionId: () => undefined,
        setWorkdir: () => undefined,
      };
      const partnerA: BotChatIdentity = { id: 'bot-a', name: 'Partner A', sessionId: 'chat-a' };
      const partnerB: BotChatIdentity = { id: 'bot-b', name: 'Partner B', sessionId: 'chat-b' };

      const view = render(<BotGlanceButton bot={partnerA} cloudHome={false} rightSidebarHost={host} />);
      expect(ensureSpy).not.toHaveBeenCalled();

      collapsed = false;
      act(() => {
        listeners.forEach((listener) => listener());
      });
      view.rerender(<BotGlanceButton bot={partnerA} cloudHome={false} rightSidebarHost={host} />);
      await waitFor(() => expect(ensureSpy).toHaveBeenCalledExactlyOnceWith({
        sessionId: 'chat-a',
        bot: partnerA,
      }));

      view.rerender(<BotGlanceButton bot={partnerB} cloudHome={false} rightSidebarHost={host} />);
      await waitFor(() => expect(ensureSpy).toHaveBeenCalledTimes(2));
      expect(ensureSpy).toHaveBeenLastCalledWith({
        sessionId: 'chat-b',
        bot: partnerB,
      });

      detached = true;
      view.rerender(<BotGlanceButton bot={partnerB} cloudHome={false} rightSidebarHost={host} />);
      detached = false;
      view.rerender(<BotGlanceButton bot={partnerB} cloudHome={false} rightSidebarHost={host} />);
      await waitFor(() => expect(ensureSpy).toHaveBeenCalledTimes(3));
    } finally {
      ensureSpy.mockRestore();
    }
  });
});
