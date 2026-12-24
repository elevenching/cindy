import { hydrateBotGlanceTabState, openBotGlanceTab } from './openBotGlanceTab';
import { beginSidebarSelection } from './sidebarSelection';
import type { BotGroupThreadFilter } from '@cindy/maker-shared/botGroupPresentation';
import {
  BOT_ACTIVITY_LIST_TOPIC,
  botGroupSidebarSessionId,
  dmThreadTopicKey,
  groupThreadListTopicKey,
  groupThreadTopicKey,
  hydrateDmThreadTabState,
  hydrateGroupThreadListTabState,
  hydrateGroupThreadTabState,
} from '@/features/bots/botGroupSidebarSession';
import { captureGroupMentionReadingIntent } from '@/features/bots/useGroupMentionPaneFocus';
import {
  ensureSidebarTabWindowsStateReady,
  findPoppedOutTabIdByTopicKey,
  isTabPoppedOut,
} from '@/lib/sidebarTabWindowState';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { addHostedTabId, isTabHostedHere, removeHostedTabId } from './tabHosting';
import { requestRightSidebarVisibility } from './sidebarCommands';
import {
  addTab,
  closeTab,
  ensureHydrated,
  getBucket,
  getSingleTabSnapshot,
  patchTabState,
  setActiveTab,
} from '../store';
import { requestRevealSessionTab, revealSessionTab } from '../globalTabs';
import { getGroupActiveTabId, getTabGroup } from '../tabGroups';

let focusCounter = 0;
function nextFocusNonce(): number {
  focusCounter += 1;
  return Date.now() * 1000 + (focusCounter % 1000);
}

async function adoptInTabWindow(
  sessionId: string,
  tabId: string,
  topicKey?: string,
  statePatch?: Record<string, unknown>,
): Promise<void> {
  addHostedTabId(tabId);
  const snapshot = getSingleTabSnapshot(sessionId, tabId);
  requestRevealSessionTab(sessionId, tabId);
  const adopted = await window.electronAPI?.sidebarTabWindow
    ?.adoptTab?.({
      tabId,
      sessionId,
      snapshot,
      ...(topicKey ? { topicKey } : {}),
    })
    .catch(() => false);
  if (adopted === false) {
    removeHostedTabId(tabId);
    await focusPoppedOutTopicTab(tabId, statePatch);
  }
}

async function focusPoppedOutTopicTab(
  tabId: string,
  statePatch?: Record<string, unknown>,
): Promise<void> {
  await window.electronAPI?.sidebarTabWindow?.focus(tabId, {
    userInitiated: true,
    ...(statePatch ? { statePatch } : {}),
  });
}

export async function openGroupThreadTab(opts: {
  groupId: string;
  rootId: string;
  title?: string;
  focusMessageId?: string;
  focusPersonalMention?: boolean;
}): Promise<string> {
  const sessionId = botGroupSidebarSessionId(opts.groupId);
  const topicKey = groupThreadTopicKey(opts.groupId, opts.rootId);
  const focusNonce = opts.focusMessageId ? nextFocusNonce() : undefined;
  const focusPatch = opts.focusMessageId && focusNonce !== undefined
    ? { focusMessageId: opts.focusMessageId, focusNonce, focusReadingIntent: captureGroupMentionReadingIntent(), ...(opts.focusPersonalMention ? { focusMentionNonce: focusNonce } : {}) }
    : undefined;

  await ensureSidebarTabWindowsStateReady();
  const poppedTabId = findPoppedOutTabIdByTopicKey(topicKey);
  if (poppedTabId) {
    if (isSidebarTabWindow() && isTabHostedHere(poppedTabId)) {
      if (focusPatch || opts.title) {
        await patchTabState(sessionId, poppedTabId, (current) => {
          const prev = hydrateGroupThreadTabState(current);
          return {
            ...prev,
            ...(opts.title && !prev.title ? { title: opts.title } : {}),
            ...(focusPatch ?? {}),
          };
        });
      }
      requestRevealSessionTab(sessionId, poppedTabId);
      return poppedTabId;
    }
    await focusPoppedOutTopicTab(poppedTabId, focusPatch);
    return poppedTabId;
  }

  await ensureHydrated(sessionId);
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((tab) => {
    if (tab.kind !== 'group-thread') return false;
    const state = hydrateGroupThreadTabState(tab.state);
    return state.groupId === opts.groupId && state.rootId === opts.rootId;
  });

  if (existing) {
    if (focusPatch || opts.title) {
      await patchTabState(sessionId, existing.id, (current) => {
        const prev = hydrateGroupThreadTabState(current);
        return {
          ...prev,
          ...(opts.title && !prev.title ? { title: opts.title } : {}),
          ...(focusPatch ?? {}),
        };
      });
    }
    if (isTabPoppedOut(existing.id)) {
      if (isSidebarTabWindow() && isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
        return existing.id;
      }
      await focusPoppedOutTopicTab(existing.id, focusPatch);
      return existing.id;
    }
    if (isSidebarTabWindow()) {
      if (isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
      } else {
        await adoptInTabWindow(sessionId, existing.id, topicKey, focusPatch);
      }
      return existing.id;
    }
    await setActiveTab(sessionId, existing.id);
    revealSessionTab(sessionId, existing.id);
    requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
    return existing.id;
  }

  const initialState = {
    groupId: opts.groupId,
    rootId: opts.rootId,
    ...(opts.title ? { title: opts.title } : {}),
    ...(focusPatch ?? {}),
  };

  if (isSidebarTabWindow()) {
    const tab = await addTab(sessionId, 'group-thread', initialState, {
      memoryOnlyTabId: topicKey,
      onOptimisticAdd: (tabId) => {
        addHostedTabId(tabId);
        requestRevealSessionTab(sessionId, tabId);
      },
    });
    await adoptInTabWindow(sessionId, tab.id, topicKey, focusPatch);
    return tab.id;
  }

  const tab = await addTab(sessionId, 'group-thread', initialState, { memoryOnlyTabId: topicKey });
  revealSessionTab(sessionId, tab.id);
  requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
  return tab.id;
}

export async function openGroupThreadListTab(opts: {
  groupId: string;
  filter?: BotGroupThreadFilter;
}): Promise<string> {
  const sessionId = botGroupSidebarSessionId(opts.groupId);
  const topicKey = groupThreadListTopicKey(opts.groupId);
  const filterPatch = opts.filter ? { filter: opts.filter } : undefined;

  await ensureSidebarTabWindowsStateReady();
  const poppedTabId = findPoppedOutTabIdByTopicKey(topicKey);
  if (poppedTabId) {
    if (isSidebarTabWindow() && isTabHostedHere(poppedTabId)) {
      if (filterPatch) {
        await patchTabState(sessionId, poppedTabId, (current) => ({
          ...hydrateGroupThreadListTabState(current),
          groupId: opts.groupId,
          ...filterPatch,
        }));
      }
      requestRevealSessionTab(sessionId, poppedTabId);
      return poppedTabId;
    }
    await focusPoppedOutTopicTab(poppedTabId, filterPatch);
    return poppedTabId;
  }

  await ensureHydrated(sessionId);
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((tab) => {
    if (tab.kind !== 'group-thread-list') return false;
    const state = hydrateGroupThreadListTabState(tab.state);
    return !state.groupId || state.groupId === opts.groupId;
  });

  if (existing) {
    if (filterPatch) {
      await patchTabState(sessionId, existing.id, (current) => ({
        ...hydrateGroupThreadListTabState(current),
        groupId: opts.groupId,
        ...filterPatch,
      }));
    }
    if (isTabPoppedOut(existing.id)) {
      if (isSidebarTabWindow() && isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
        return existing.id;
      }
      await focusPoppedOutTopicTab(existing.id, filterPatch);
      return existing.id;
    }
    if (isSidebarTabWindow()) {
      if (isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
      } else {
        await adoptInTabWindow(sessionId, existing.id, topicKey, filterPatch);
      }
      return existing.id;
    }
    await setActiveTab(sessionId, existing.id);
    revealSessionTab(sessionId, existing.id);
    requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
    return existing.id;
  }

  const initialState = {
    groupId: opts.groupId,
    filter: opts.filter ?? 'mine',
  };

  if (isSidebarTabWindow()) {
    const tab = await addTab(sessionId, 'group-thread-list', initialState, {
      memoryOnlyTabId: topicKey,
      onOptimisticAdd: (tabId) => {
        addHostedTabId(tabId);
        requestRevealSessionTab(sessionId, tabId);
      },
    });
    await adoptInTabWindow(sessionId, tab.id, topicKey, filterPatch);
    return tab.id;
  }

  const tab = await addTab(sessionId, 'group-thread-list', initialState, { memoryOnlyTabId: topicKey });
  revealSessionTab(sessionId, tab.id);
  requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
  return tab.id;
}

export async function toggleGroupThreadListTab(
  groupId: string,
  sidebarCollapsed: boolean,
): Promise<void> {
  await ensureSidebarTabWindowsStateReady();
  const poppedTabId = findPoppedOutTabIdByTopicKey(groupThreadListTopicKey(groupId));
  if (poppedTabId) {
    await openGroupThreadListTab({ groupId });
    return;
  }

  const sessionId = botGroupSidebarSessionId(groupId);
  await ensureHydrated(sessionId);
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((tab) => {
    if (tab.kind !== 'group-thread-list') return false;
    const state = hydrateGroupThreadListTabState(tab.state);
    return !state.groupId || state.groupId === groupId;
  });

  if (existing && !sidebarCollapsed && !isTabPoppedOut(existing.id)) {
    const groupActive = getGroupActiveTabId(getTabGroup(existing.id), sessionId);
    const isVisible = groupActive ? groupActive === existing.id : bucket.activeTabId === existing.id;
    if (isVisible) {
      await closeTab(sessionId, existing.id);
      return;
    }
  }
  await openGroupThreadListTab({ groupId });
}

export async function toggleBotActivityTab(opts: {
  botId: string;
  rootSessionId: string;
  rightSidebarCollapsed: boolean;
  visibleTabId?: string | null;
}): Promise<void> {
  const selected = beginSidebarSelection();
  const sessionId = opts.rootSessionId;
  await ensureSidebarTabWindowsStateReady();
  await ensureHydrated(sessionId);
  if (!selected()) return;
  const popped = findPoppedOutTabIdByTopicKey(dmThreadTopicKey(sessionId, BOT_ACTIVITY_LIST_TOPIC, true));
  if (popped) {
    await focusPoppedOutTopicTab(popped, { activityList: true, rootClientId: '' });
    return;
  }
  const bucket = getBucket(sessionId);
  const activeTabId = opts.visibleTabId === undefined ? bucket.activeTabId : opts.visibleTabId;
  const existing = bucket.tabs.find(tab => tab.kind === 'bot-glance');
  const state = hydrateBotGlanceTabState(existing?.state);
  if (existing && !opts.rightSidebarCollapsed && activeTabId === existing.id && !isTabPoppedOut(existing.id)
    && state.activeSubTab === 'goals' && !state.selectedGoalId) {
    requestRightSidebarVisibility('close', { sessionId, userInitiated: true, partnerScope: true });
    return;
  }
  await openBotGlanceTab({ sessionId, bot: { id: opts.botId, name: '' }, selectedGoalId: null, isCurrent: selected });
}

export async function openDmThreadTab(opts: {
  botId: string;
  focusMessageId?: string;
  sidebarSessionId?: string;
  rootSessionId: string;
  rootClientId: string;
  threadSessionId?: string | null;
  activity?: true;
  background?: () => boolean;
  title?: string;
}): Promise<string> {
  if (opts.background) return '';
  const current = beginSidebarSelection();
  const sessionId = opts.sidebarSessionId ?? opts.rootSessionId;
  const focusPatch = opts.focusMessageId ? { focusMessageId: opts.focusMessageId, focusNonce: nextFocusNonce() } : undefined;
  const topicKey = dmThreadTopicKey(opts.rootSessionId, opts.rootClientId, opts.activity);
  await ensureSidebarTabWindowsStateReady();
  if (!current()) return '';
  if (opts.activity) {
    const listTab = findPoppedOutTabIdByTopicKey(dmThreadTopicKey(opts.rootSessionId, BOT_ACTIVITY_LIST_TOPIC, true));
    if (listTab) {
      const patch = { rootClientId: opts.rootClientId, ...(opts.title ? { title: opts.title } : {}), activityList: undefined };
      if (isSidebarTabWindow() && isTabHostedHere(listTab)) {
        await patchTabState(sessionId, listTab, current => ({ ...hydrateDmThreadTabState(current), ...patch }));
        requestRevealSessionTab(sessionId, listTab);
      } else await focusPoppedOutTopicTab(listTab, patch);
      return listTab;
    }
    const popped = findPoppedOutTabIdByTopicKey(topicKey);
    if (popped) {
      await focusPoppedOutTopicTab(popped);
      return popped;
    }
    return openBotGlanceTab({ sessionId, bot: { id: opts.botId, name: '' },
      selectedGoalId: opts.rootClientId || null, isCurrent: current });
  }

  const poppedTabId = findPoppedOutTabIdByTopicKey(topicKey);
  if (poppedTabId) {
    if (isSidebarTabWindow() && isTabHostedHere(poppedTabId)) {
      if (focusPatch) await patchTabState(sessionId, poppedTabId, current => ({ ...hydrateDmThreadTabState(current), ...focusPatch }));
      requestRevealSessionTab(sessionId, poppedTabId);
      return poppedTabId;
    }
    await focusPoppedOutTopicTab(poppedTabId, focusPatch);
    return poppedTabId;
  }

  await ensureHydrated(sessionId);
  if (!current()) return '';
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((tab) => {
    if (tab.kind !== 'dm-thread') return false;
    const state = hydrateDmThreadTabState(tab.state);
    return (state.rootSessionId || sessionId) === opts.rootSessionId && state.rootClientId === opts.rootClientId && state.activity === opts.activity;
  });

  if (existing) {
    if (focusPatch || opts.threadSessionId || opts.title) {
      await patchTabState(sessionId, existing.id, (current) => {
        const prev = hydrateDmThreadTabState(current);
        return {
          ...prev,
          ...focusPatch,
          ...(opts.threadSessionId && !prev.threadSessionId
            ? { threadSessionId: opts.threadSessionId }
            : {}),
          ...(opts.title && !prev.title ? { title: opts.title } : {}),
        };
      });
    }
    if (!current()) return '';
    if (isTabPoppedOut(existing.id)) {
      if (isSidebarTabWindow() && isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
        return existing.id;
      }
      await focusPoppedOutTopicTab(existing.id, focusPatch);
      return existing.id;
    }
    if (isSidebarTabWindow()) {
      if (isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
      } else {
        await adoptInTabWindow(sessionId, existing.id, topicKey, focusPatch);
      }
      return existing.id;
    }
    await setActiveTab(sessionId, existing.id);
    if (!current()) return '';
    revealSessionTab(sessionId, existing.id);
    requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
    return existing.id;
  }

  const initialState = {
    botId: opts.botId,
    ...focusPatch,
    rootSessionId: opts.rootSessionId,
    rootClientId: opts.rootClientId,
    ...(opts.threadSessionId ? { threadSessionId: opts.threadSessionId } : {}),
    ...(opts.title ? { title: opts.title } : {}),
  };

  if (isSidebarTabWindow()) {
    const tab = await addTab(sessionId, 'dm-thread', initialState, {
      onOptimisticAdd: (tabId) => {
        addHostedTabId(tabId);
        requestRevealSessionTab(sessionId, tabId);
      },
    });
    await adoptInTabWindow(sessionId, tab.id, topicKey, focusPatch);
    return tab.id;
  }

  const tab = await addTab(sessionId, 'dm-thread', initialState, { activate: false });
  if (!current()) return '';
  await setActiveTab(sessionId, tab.id);
  if (!current()) return '';
  revealSessionTab(sessionId, tab.id);
  requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
  return tab.id;
}
