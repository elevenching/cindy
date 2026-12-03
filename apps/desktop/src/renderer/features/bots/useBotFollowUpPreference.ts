/**
 * 伙伴对话运行中发送消息的默认投递方式：
 *   - follow 跟随通用：与普通任务的运行中发送偏好（chat.followUpBehavior）一致（默认）。
 *   - queue 排队：消息排在当前轮之后发出。
 *   - steer 插话：消息并入正在运行的这一轮，不打断。
 *
 * 主进程按账号作用域持久化在 `<ownerRoot>/bot-chat-settings.json`（仅存 override，选回默认删除文件）；
 * renderer 保留模块级同步真相源与 localStorage 镜像，保障键盘热路径同步读取与首帧无闪烁。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  getComposerFollowUpBehavior,
  type ComposerFollowUpBehavior,
} from '@/hooks/useComposerFollowUpPreference';
import {
  DEFAULT_BOT_CHAT_SETTINGS,
  parseBotFollowUpBehavior,
  resolveBotFollowUpBehavior,
  type BotFollowUpBehavior,
} from '../../../shared/botChatSettings';

export const BOT_FOLLOW_UP_STORAGE_KEY = 'bots.chat.followUpBehavior';
export const DEFAULT_BOT_FOLLOW_UP: BotFollowUpBehavior = DEFAULT_BOT_CHAT_SETTINGS.followUpBehavior;

let memoryValue: BotFollowUpBehavior | null = null;
let loadedOwnerKey: string | null = null;
let loadPromise: Promise<void> | null = null;
let writeSequence = 0;
let bridgeSubscribed = false;
let ownerSubscribed = false;
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

function ownerKey(): string {
  const owner = getDataOwnerGeneration();
  return `${owner.dataOwnerId ?? 'none'}:${owner.generation}`;
}

function writeStorageMirror(next: BotFollowUpBehavior): void {
  try {
    if (next === DEFAULT_BOT_FOLLOW_UP) {
      localStorage.removeItem(BOT_FOLLOW_UP_STORAGE_KEY);
    } else {
      localStorage.setItem(BOT_FOLLOW_UP_STORAGE_KEY, next);
    }
  } catch {
    // localStorage may be unavailable in a restricted renderer.
  }
}

function applyValue(next: BotFollowUpBehavior): void {
  if (memoryValue === next) return;
  memoryValue = next;
  writeStorageMirror(next);
  notify();
}

function botsChatSettingsApi() {
  const bots = typeof window !== 'undefined' ? window.electronAPI?.localDb?.bots : undefined;
  if (!bots || typeof bots.getChatSettings !== 'function' || typeof bots.setChatSettings !== 'function') {
    return null;
  }
  return {
    getChatSettings: bots.getChatSettings,
    setChatSettings: bots.setChatSettings,
    onChatSettingsChanged: typeof bots.onChatSettingsChanged === 'function' ? bots.onChatSettingsChanged : undefined,
  };
}

function ensureHostSubscriptions(): void {
  if (!ownerSubscribed) {
    ownerSubscribed = true;
    subscribeDataOwnerGeneration(() => {
      loadedOwnerKey = null;
      loadPromise = null;
      void syncFromHost();
    });
  }
  if (!bridgeSubscribed) {
    const api = botsChatSettingsApi();
    if (api && typeof api.onChatSettingsChanged === 'function') {
      bridgeSubscribed = true;
      api.onChatSettingsChanged((payload, ownerStamp) => {
        if (!isDataOwnerPushCurrent(ownerStamp)) return;
        const parsed = parseBotFollowUpBehavior(
          payload && typeof payload === 'object'
            ? (payload as { followUpBehavior?: unknown }).followUpBehavior
            : undefined,
        );
        if (parsed) {
          loadedOwnerKey = ownerKey();
          applyValue(parsed);
        }
      });
    }
  }
}

function syncFromHost(): Promise<void> {
  const api = botsChatSettingsApi();
  if (!api) return Promise.resolve();
  const key = ownerKey();
  if (loadedOwnerKey === key && loadPromise === null) return Promise.resolve();
  if (loadPromise) return loadPromise;
  const capturedOwner = getDataOwnerGeneration();
  const seqAtStart = writeSequence;
  const run = api
    .getChatSettings()
    .then((state) => {
      if (!isDataOwnerGenerationCurrent(capturedOwner)) return;
      loadedOwnerKey = key;
      if (writeSequence !== seqAtStart) return;
      const parsed = parseBotFollowUpBehavior(state?.followUpBehavior) ?? DEFAULT_BOT_FOLLOW_UP;
      applyValue(parsed);
    })
    .catch(() => {
      // Keep the local mirror when IPC is unavailable or reloading.
    })
    .finally(() => {
      if (loadPromise === run) loadPromise = null;
    });
  loadPromise = run;
  return run;
}

export function getBotFollowUpBehavior(): BotFollowUpBehavior {
  if (memoryValue !== null) return memoryValue;
  try {
    const parsed = parseBotFollowUpBehavior(localStorage.getItem(BOT_FOLLOW_UP_STORAGE_KEY));
    if (parsed) return (memoryValue = parsed);
  } catch {
    // localStorage may be unavailable in a restricted renderer.
  }
  return DEFAULT_BOT_FOLLOW_UP;
}

export function getEffectiveBotFollowUpBehavior(
  globalBehavior: ComposerFollowUpBehavior = getComposerFollowUpBehavior(),
): ComposerFollowUpBehavior {
  return resolveBotFollowUpBehavior(getBotFollowUpBehavior(), globalBehavior);
}

export function setBotFollowUpBehavior(next: BotFollowUpBehavior): void {
  const seq = ++writeSequence;
  const capturedOwner = getDataOwnerGeneration();
  memoryValue = next;
  writeStorageMirror(next);
  notify();
  const api = botsChatSettingsApi();
  if (!api) return;
  void api
    .setChatSettings({ followUpBehavior: next })
    .then((state) => {
      if (!isDataOwnerGenerationCurrent(capturedOwner) || writeSequence !== seq) return;
      loadedOwnerKey = ownerKey();
      const parsed = parseBotFollowUpBehavior(state?.followUpBehavior) ?? DEFAULT_BOT_FOLLOW_UP;
      applyValue(parsed);
    })
    .catch(() => {
      // Retain optimistic in-memory value on transient IPC error.
    });
}

export function useBotFollowUpPreference(): {
  preference: BotFollowUpBehavior;
  isCustomized: boolean;
  setPreference: (next: BotFollowUpBehavior) => void;
} {
  const [preference, setState] = useState<BotFollowUpBehavior>(getBotFollowUpBehavior);

  const setPreference = useCallback((next: BotFollowUpBehavior) => {
    setBotFollowUpBehavior(next);
  }, []);

  useEffect(() => {
    ensureHostSubscriptions();
    void syncFromHost();
    const sync = () => setState(getBotFollowUpBehavior());
    listeners.add(sync);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== BOT_FOLLOW_UP_STORAGE_KEY) return;
      memoryValue = parseBotFollowUpBehavior(event.newValue) ?? DEFAULT_BOT_FOLLOW_UP;
      notify();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return {
    preference,
    isCustomized: preference !== DEFAULT_BOT_FOLLOW_UP,
    setPreference,
  };
}

/** Test-only reset for the module-level sources of truth. */
export function _resetBotFollowUpPreferenceForTests(): void {
  memoryValue = null;
  loadedOwnerKey = null;
  loadPromise = null;
  writeSequence = 0;
  bridgeSubscribed = false;
  listeners.clear();
}
