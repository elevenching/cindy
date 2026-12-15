import { beginSidebarSelection, captureSidebarSelection } from './sidebarSelection';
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
  const bucket = getBucket(sessionId);
  const activeTabId = opts.visibleTabId === undefined ? bucket.activeTabId : opts.visibleTabId;
  const existing = bucket.tabs.find(tab => tab.kind === 'dm-thread'
    && hydrateDmThreadTabState(tab.state).activity);
  if (existing && hydrateDmThreadTabState(existing.state).activityList
    && !opts.rightSidebarCollapsed && activeTabId === existing.id
    && !isTabPoppedOut(existing.id)) {
    requestRightSidebarVisibility('close', { sessionId, userInitiated: true, partnerScope: true });
    return;
  }
  if (!existing) {
    const tab = await addTab(sessionId, 'dm-thread', {
      botId: opts.botId, rootSessionId: sessionId, rootClientId: '', activity: true, activityList: true,
    }, { activate: false });
    if (!selected()) return;
    await setActiveTab(sessionId, tab.id, { userInitiated: true });
    if (!selected()) return;
    revealSessionTab(sessionId, tab.id);
    requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
    return;
  }
  if (isTabPoppedOut(existing.id)) {
    await focusPoppedOutTopicTab(existing.id, { activityList: true });
    return;
  }
  await patchTabState(sessionId, existing.id, current => ({
    ...hydrateDmThreadTabState(current),
    activityList: true,
  }));
  if (!selected()) return;
  if (getBucket(sessionId).activeTabId !== existing.id) {
    await setActiveTab(sessionId, existing.id, { userInitiated: true });
    if (!selected()) return;
  }
  revealSessionTab(sessionId, existing.id);
  requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
}

export async function openDmThreadTab(opts: {
  botId: string;
  sidebarSessionId?: string;
  rootSessionId: string;
  rootClientId: string;
  threadSessionId?: string | null;
  activity?: true;
  background?: () => boolean;
  title?: string;
}): Promise<string> {
  if (opts.background && isSidebarTabWindow()) return '';
  const selected = opts.background ? captureSidebarSelection() : beginSidebarSelection();
  const current = () => selected() && (opts.background?.() ?? true);
  const sessionId = opts.sidebarSessionId ?? opts.rootSessionId;
  const topicKey = dmThreadTopicKey(opts.rootSessionId, opts.rootClientId, opts.activity);
  if (opts.activity) {
    const listTab = findPoppedOutTabIdByTopicKey(
      dmThreadTopicKey(opts.rootSessionId, BOT_ACTIVITY_LIST_TOPIC, true),
    );
    if (listTab) {
      if (isSidebarTabWindow() && isTabHostedHere(listTab)) {
        if (!opts.background) {
          await patchTabState(sessionId, listTab, current => ({
            ...hydrateDmThreadTabState(current),
            rootClientId: opts.rootClientId,
            ...(opts.title ? { title: opts.title } : {}),
            activityList: undefined,
          }));
          requestRevealSessionTab(sessionId, listTab);
        }
        return listTab;
      }
      if (!opts.background) {
        await focusPoppedOutTopicTab(listTab, {
          rootClientId: opts.rootClientId,
          ...(opts.title ? { title: opts.title } : {}),
          activityList: undefined,
        });
      }
      return listTab;
    }
  }
  if (opts.activity && !isSidebarTabWindow()) {
    const state = {
      botId: opts.botId,
      rootSessionId: sessionId,
      rootClientId: opts.rootClientId,
      activity: true as const,
      ...(opts.title && { title: opts.title }),
    };
    await ensureSidebarTabWindowsStateReady();
    await ensureHydrated(sessionId);
    if (!current()) return '';
    const popped = findPoppedOutTabIdByTopicKey(topicKey);
    if (popped) {
      if (!opts.background) await focusPoppedOutTopicTab(popped);
      return popped;
    }
    const activities = getBucket(sessionId).tabs.filter(tab => tab.kind === 'dm-thread'
      && hydrateDmThreadTabState(tab.state).activity);
    if (opts.background && activities.length) return activities[0].id;
    const existing = activities.find(tab => !isTabPoppedOut(tab.id));
    const tab = existing ?? await addTab(sessionId, 'dm-thread', state, { activate: false });
    if (existing && (hydrateDmThreadTabState(existing.state).rootClientId !== opts.rootClientId
      || hydrateDmThreadTabState(existing.state).activityList)) {
      await patchTabState(sessionId, existing.id, () => state);
    }
    if (!opts.background && current()) {
      await setActiveTab(sessionId, tab.id);
      if (!current()) return '';
      revealSessionTab(sessionId, tab.id);
      requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
    }
    return tab.id;
  }

  await ensureSidebarTabWindowsStateReady();
  if (!current()) return '';
  const poppedTabId = findPoppedOutTabIdByTopicKey(topicKey);
  if (poppedTabId) {
    if (isSidebarTabWindow() && isTabHostedHere(poppedTabId)) {
      requestRevealSessionTab(sessionId, poppedTabId);
      return poppedTabId;
    }
    await focusPoppedOutTopicTab(poppedTabId);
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
    if (opts.threadSessionId || opts.title) {
      await patchTabState(sessionId, existing.id, (current) => {
        const prev = hydrateDmThreadTabState(current);
        return {
          ...prev,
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
      await focusPoppedOutTopicTab(existing.id);
      return existing.id;
    }
    if (isSidebarTabWindow()) {
      if (isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
      } else {
        await adoptInTabWindow(sessionId, existing.id, topicKey);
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
    rootSessionId: opts.rootSessionId,
    rootClientId: opts.rootClientId,
    ...(opts.activity && { activity: true }),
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
    await adoptInTabWindow(sessionId, tab.id, topicKey);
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
