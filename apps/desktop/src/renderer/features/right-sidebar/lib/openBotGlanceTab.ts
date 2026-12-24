import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { beginSidebarSelection, captureSidebarSelection } from './sidebarSelection';
import { useCallback, useSyncExternalStore } from 'react';
import { readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import type { BotChatIdentity } from '@/features/bots/BotSessionContentHeader';
import { getSidebarTabWindowsState, isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { revealSessionTab } from '../globalTabs';
import { buildTabAvailabilities, projectAvailableTabs } from '../tabAvailability';
import {
  DEFAULT_TAB_GROUP,
  getGroupActiveTabId,
  subscribeTabGroups,
  getTabGroup,
  getTabGroupAssignments,
  setGroupActiveTabId,
  setTabGroup,
  tabGroupOf,
} from '../tabGroups';
import type { TabState } from '../types';
import { requestRightSidebarVisibility } from './sidebarCommands';
import {
  addOrFocusSingletonTab,
  closeTab,
  ensureHydrated,
  getBucket,
  patchTabState,
  setActiveTab,
  subscribe as subscribeSidebarTabs,
} from '../store';

export type BotGlanceSubTab = 'goals' | 'overview' | 'task' | 'channels' | 'memory';

export interface BotGlanceTabState {
  botId: string;
  botName?: string;
  templateId?: string;
  deviceId?: string;
  deviceName?: string;
  avatar?: string | null;
  avatarColor?: string | null;
  cloudHome?: boolean;
  activeSubTab?: BotGlanceSubTab;
  taskOrigin?: 'goals' | 'overview';
  taskOriginGoalId?: string | null;
  selectedGoalId?: string | null;
  selectedTaskId?: string | null;
  selectedTaskDeviceId?: string | null;
}

function hydrateSubTab(value: unknown): BotGlanceSubTab | undefined {
  if (value === 'goals' || value === 'channels' || value === 'memory' || value === 'overview' || value === 'task') return value;
  return undefined;
}

export function hydrateBotGlanceTabState(raw: unknown): BotGlanceTabState {
  if (!raw || typeof raw !== 'object') {
    return { botId: '' };
  }
  const obj = raw as Record<string, unknown>;
  return {
    botId: typeof obj.botId === 'string' ? obj.botId : '',
    botName: typeof obj.botName === 'string' ? obj.botName : undefined,
    templateId: typeof obj.templateId === 'string' ? obj.templateId : undefined,
    deviceId: typeof obj.deviceId === 'string' ? obj.deviceId : undefined,
    deviceName: typeof obj.deviceName === 'string' ? obj.deviceName : undefined,
    avatar: typeof obj.avatar === 'string' || obj.avatar === null ? obj.avatar : undefined,
    avatarColor:
      typeof obj.avatarColor === 'string' || obj.avatarColor === null ? obj.avatarColor : undefined,
    cloudHome: typeof obj.cloudHome === 'boolean' ? obj.cloudHome : undefined,
    activeSubTab: hydrateSubTab(obj.activeSubTab),
    taskOrigin: obj.taskOrigin === 'goals' || obj.taskOrigin === 'overview' ? obj.taskOrigin : undefined,
    taskOriginGoalId: typeof obj.taskOriginGoalId === 'string' ? obj.taskOriginGoalId : null,
    selectedGoalId: typeof obj.selectedGoalId === 'string' && obj.selectedGoalId ? obj.selectedGoalId : null,
    selectedTaskId:
      typeof obj.selectedTaskId === 'string' && obj.selectedTaskId.length > 0
        ? obj.selectedTaskId
        : null,
    selectedTaskDeviceId:
      typeof obj.selectedTaskDeviceId === 'string' && obj.selectedTaskDeviceId.length > 0
        ? obj.selectedTaskDeviceId
        : null,
  };
}

export interface OpenBotGlanceTabOptions {
  sessionId: string;
  bot: Pick<
    BotChatIdentity,
    'id' | 'name' | 'templateId' | 'deviceId' | 'deviceName' | 'avatar' | 'avatarColor'
  >;
  cloudHome?: boolean;
  selectedGoalId?: string | null;
  selectedTaskId?: string | null;
  selectedTaskDeviceId?: string | null;
  userInitiated?: boolean;
  skipAutoNavigate?: boolean;
  isCurrent?: () => boolean;
}

export async function openBotGlanceTab(opts: OpenBotGlanceTabOptions): Promise<string> {
  const {
    sessionId,
    bot,
    cloudHome,
    selectedTaskId,
    selectedTaskDeviceId,
    userInitiated = true,
    skipAutoNavigate = false,
  } = opts;
  const current = opts.isCurrent ?? beginSidebarSelection();
  if (!current()) return '';
  const owner = getDataOwnerGeneration();
  requestRightSidebarVisibility('open', {
    sessionId,
    userInitiated,
    partnerScope: true,
    ...(skipAutoNavigate ? { skipNavigate: true } : {}),
  });
  const bucketBefore = getBucket(sessionId);
  if (!bucketBefore.hydrated) {
    await ensureHydrated(sessionId);
  }

  const nextState = (current: unknown): BotGlanceTabState => {
    const prev = hydrateBotGlanceTabState(current);
    const nextTaskId = selectedTaskId !== undefined ? selectedTaskId : (prev.selectedTaskId ?? null);
    const nextTaskDeviceId =
      selectedTaskId !== undefined
        ? selectedTaskId
          ? (selectedTaskDeviceId ?? null)
          : null
        : (prev.selectedTaskDeviceId ?? null);
    return {
      ...prev,
      botId: bot.id || prev.botId,
      botName: bot.name || prev.botName,
      templateId: bot.templateId ?? prev.templateId,
      deviceId: bot.deviceId,
      deviceName: bot.deviceName,
      avatar: bot.avatar !== undefined ? bot.avatar : prev.avatar,
      avatarColor: bot.avatarColor !== undefined ? bot.avatarColor : prev.avatarColor,
      ...(cloudHome !== undefined ? { cloudHome } : {}),
      activeSubTab: opts.selectedGoalId !== undefined ? 'goals' : selectedTaskId !== undefined ? 'overview' : prev.activeSubTab,
      selectedGoalId: opts.selectedGoalId !== undefined ? opts.selectedGoalId : prev.selectedGoalId,
      ...(selectedTaskId !== undefined && { taskOrigin: undefined, taskOriginGoalId: null }),
      selectedTaskId: nextTaskId,
      selectedTaskDeviceId: nextTaskDeviceId,
    };
  };

  let bucket = getBucket(sessionId);
  let existing = bucket.tabs.find((t) => t.kind === 'bot-glance');
  if (current() && existing && isTabPoppedOut(existing.id)) {
    await closeTab(sessionId, existing.id);
    if (!current()) return '';
    bucket = getBucket(sessionId);
    existing = bucket.tabs.find((t) => t.kind === 'bot-glance');
    if (existing && isTabPoppedOut(existing.id)) {
      await patchTabState(sessionId, existing.id, nextState);
      await setActiveTab(sessionId, existing.id, { userInitiated });
      return existing.id;
    }
  }

  if (!current()) {
    if (isDataOwnerGenerationCurrent(owner) && !bucket.tabs.length && selectedTaskId == null) {
      await addOrFocusSingletonTab(sessionId, 'bot-glance', nextState(null), { activate: false });
    }
    return '';
  }
  const tab = existing ?? await addOrFocusSingletonTab(sessionId, 'bot-glance', nextState(null), { activate: false });
  if (!current()) return '';
  if (getTabGroup(tab.id) !== DEFAULT_TAB_GROUP) setTabGroup(tab.id, DEFAULT_TAB_GROUP);
  setGroupActiveTabId(DEFAULT_TAB_GROUP, sessionId, tab.id);
  await patchTabState(sessionId, tab.id, nextState);
  if (!current()) return '';
  if (getBucket(sessionId).activeTabId !== tab.id) {
    await setActiveTab(sessionId, tab.id, { userInitiated });
  }
  if (!current()) return '';
  if (userInitiated) revealSessionTab(sessionId, tab.id);
  return tab.id;
}

export async function resetBotGlanceToOverview(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const selected = captureSidebarSelection();
  const bucketBefore = getBucket(sessionId);
  if (!bucketBefore.hydrated) {
    await ensureHydrated(sessionId);
  }
  if (!selected()) return;
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((tab) => tab.kind === 'bot-glance');
  if (!existing) return;
  const current = hydrateBotGlanceTabState(existing.state);
  if (
    current.activeSubTab === 'overview' &&
    !current.selectedTaskId &&
    !current.selectedTaskDeviceId
  ) {
    return;
  }
  await patchTabState(sessionId, existing.id, (raw) => ({
    ...hydrateBotGlanceTabState(raw),
    activeSubTab: 'overview',
    selectedTaskId: null,
    selectedTaskDeviceId: null,
  }));
}

function isLegacyPrunedTabKind(kind: string): boolean {
  return (
    kind.startsWith('ghost:') ||
    kind === 'bot-delegations' ||
    kind === 'bot-artifacts' ||
    kind === 'bot-workbench' ||
    kind === 'routines'
  );
}

function hasRenderableAttachedSessionTab(
  tabs: readonly TabState[],
  activeTabId: string | null,
  opts: {
    remoteHostId: string | null;
    deviceLinkDeviceId?: string | null;
    subagentsAvailable?: boolean;
  },
): boolean {
  if (tabs.length === 0) return false;
  const poppedOutIds = Object.keys(getSidebarTabWindowsState());
  const hiddenTabIds = poppedOutIds.length > 0 ? new Set(poppedOutIds) : undefined;
  const availabilities = buildTabAvailabilities({
    installedGhosts: readInstalledGhostsSnapshot(),
    remoteHostId: opts.remoteHostId,
    deviceLinkDeviceId: opts.deviceLinkDeviceId,
    subagentsAvailable: opts.subagentsAvailable,
    hiddenTabIds,
  });
  const assignments = getTabGroupAssignments();
  return projectAvailableTabs(tabs, activeTabId, availabilities.session).tabs.some(
    (tab) =>
      !isLegacyPrunedTabKind(tab.kind) && tabGroupOf(assignments, tab.id) === DEFAULT_TAB_GROUP,
  );
}

export interface EnsureBotGlanceOverviewTabOptions
  extends Omit<
    OpenBotGlanceTabOptions,
    'selectedTaskId' | 'selectedTaskDeviceId' | 'userInitiated' | 'cloudHome'
  > {
  availabilityInput?: {
    remoteHostId: string | null;
    deviceLinkDeviceId?: string | null;
    subagentsAvailable?: boolean;
  };
}

export async function ensureBotGlanceOverviewTab(
  opts: EnsureBotGlanceOverviewTabOptions,
): Promise<string | null> {
  const { sessionId, bot, availabilityInput } = opts;
  if (!sessionId) return null;
  const selected = captureSidebarSelection();
  const bucketBefore = getBucket(sessionId);
  if (!bucketBefore.hydrated) {
    await ensureHydrated(sessionId);
  }
  if (!selected()) return null;
  const availabilityOpts = {
    remoteHostId: availabilityInput?.remoteHostId ?? null,
    deviceLinkDeviceId:
      availabilityInput !== undefined ? availabilityInput.deviceLinkDeviceId : (bot.deviceId ?? null),
    subagentsAvailable: availabilityInput?.subagentsAvailable,
  };
  let bucket = getBucket(sessionId);
  if (hasRenderableAttachedSessionTab(bucket.tabs, bucket.activeTabId, availabilityOpts)) {
    return null;
  }

  let existing = bucket.tabs.find((tab) => tab.kind === 'bot-glance');
  if (existing && isTabPoppedOut(existing.id)) {
    await closeTab(sessionId, existing.id);
    if (!selected()) return null;
    bucket = getBucket(sessionId);
    if (hasRenderableAttachedSessionTab(bucket.tabs, bucket.activeTabId, availabilityOpts)) {
      return null;
    }
    existing = bucket.tabs.find((tab) => tab.kind === 'bot-glance');
    if (existing && isTabPoppedOut(existing.id)) {
      return null;
    }
  }

  if (existing) {
    if (getTabGroup(existing.id) !== DEFAULT_TAB_GROUP) {
      setTabGroup(existing.id, DEFAULT_TAB_GROUP);
    }
    setGroupActiveTabId(DEFAULT_TAB_GROUP, sessionId, existing.id);
    if (bucket.activeTabId !== existing.id) {
      await setActiveTab(sessionId, existing.id);
    }
    return existing.id;
  }

  const initialState: BotGlanceTabState = {
    botId: bot.id,
    botName: bot.name,
    templateId: bot.templateId,
    deviceId: bot.deviceId,
    deviceName: bot.deviceName,
    avatar: bot.avatar,
    avatarColor: bot.avatarColor,
    selectedTaskId: null,
    selectedTaskDeviceId: null,
  };
  const tab = await addOrFocusSingletonTab(sessionId, 'bot-glance', initialState);
  return tab.id;
}

export async function toggleBotGlanceTab(opts: {
  sessionId: string;
  bot: Pick<
    BotChatIdentity,
    'id' | 'name' | 'templateId' | 'deviceId' | 'deviceName' | 'avatar' | 'avatarColor'
  >;
  cloudHome?: boolean;
  rightSidebarCollapsed: boolean;
  agentBot?: boolean;
  visibleTabId?: string | null;
}): Promise<void> {
  const { sessionId, bot, cloudHome, rightSidebarCollapsed, visibleTabId } = opts;
  const isCurrent = beginSidebarSelection();
  await ensureHydrated(sessionId);
  if (!isCurrent()) return;
  const bucket = getBucket(sessionId);
  const activeId = visibleTabId === undefined ? bucket.activeTabId : visibleTabId;
  const activeTab = bucket.tabs.find((tab) => tab.id === activeId);

  if (!rightSidebarCollapsed && activeTab?.kind === 'bot-glance') {
    const state = hydrateBotGlanceTabState(activeTab.state);
    if (state.selectedTaskId && (!state.activeSubTab || state.activeSubTab === 'task' || (state.activeSubTab === 'overview' && !state.taskOrigin))) {
      await patchTabState(sessionId, activeTab.id, (current) => ({
        ...hydrateBotGlanceTabState(current),
        activeSubTab: 'overview',
        selectedTaskId: null,
        selectedTaskDeviceId: null,
      }));
      return;
    }
    requestRightSidebarVisibility('close', { sessionId, userInitiated: true, partnerScope: true });
    return;
  }

  await openBotGlanceTab({
    sessionId,
    bot,
    cloudHome,
    ...(!opts.agentBot && { selectedTaskId: null }),
    isCurrent,
    userInitiated: true,
  });
}

export function useActiveBotGlanceTaskId(partnerSessionId: string | null | undefined): string | null {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!partnerSessionId) return () => {};
      const offTabs = subscribeSidebarTabs((changedId) => {
        if (changedId === partnerSessionId) listener();
      });
      const offGroups = subscribeTabGroups(listener);
      return () => {
        offTabs();
        offGroups();
      };
    },
    [partnerSessionId],
  );
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!partnerSessionId) return null;
      const bucket = getBucket(partnerSessionId);
      const glanceTab = bucket.tabs.find((tab) => tab.kind === 'bot-glance');
      if (!glanceTab) return null;
      const groupActive = getGroupActiveTabId(getTabGroup(glanceTab.id), partnerSessionId);
      const state = hydrateBotGlanceTabState(glanceTab.state);
      if (state.activeSubTab === 'overview' && state.taskOrigin) return null;
      if (state.activeSubTab && state.activeSubTab !== 'overview' && state.activeSubTab !== 'task') return null;
      if (groupActive) {
        if (groupActive !== glanceTab.id) return null;
        return state.selectedTaskId ?? null;
      }
      const active = bucket.tabs.find((tab) => tab.id === bucket.activeTabId);
      if (active?.kind !== 'bot-glance') return null;
      return state.selectedTaskId ?? null;
    },
    () => null,
  );
}
