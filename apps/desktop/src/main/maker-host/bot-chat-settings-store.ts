import path from 'node:path';
import { app } from 'electron';
import {
  DEFAULT_BOT_CHAT_SETTINGS,
  normalizeBotFollowUpBehavior,
  parseBotFollowUpBehavior,
  type BotChatSettings,
} from '../../shared/botChatSettings.js';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile, type OverrideSettingsState } from './override-settings-file.js';

const log = desktopMakerLogger.child('bot-chat-settings-store');

function settingsFilePath(rootPath: string): string {
  return path.join(rootPath, 'bot-chat-settings.json');
}

function normalize(raw: unknown): BotChatSettings {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  return {
    followUpBehavior: normalizeBotFollowUpBehavior(record.followUpBehavior),
  };
}

export function createBotChatSettingsStore(ports: {
  legacyUserDataDir(): string;
  log: { info(message: string, meta: Record<string, unknown>): void; warn(message: string, meta: Record<string, unknown>): void };
}) {
  const stores = new Map<string, ReturnType<typeof createOverrideSettingsFile<BotChatSettings>>>();

  function currentStore(rootPath?: string) {
    const ownerRoot = rootPath
      ?? (getActiveAppSession().dataOwnerId ? ownerScopedUserDataPath() : null);
    const key = ownerRoot ?? '<global>';
    let current = stores.get(key);
    if (!current) {
      current = createOverrideSettingsFile<BotChatSettings>({
        filePath: () => settingsFilePath(ownerRoot ?? ports.legacyUserDataDir()),
        defaults: DEFAULT_BOT_CHAT_SETTINGS,
        normalize,
        log: ports.log,
        label: 'bot-chat-settings',
        scopeKey: rootPath ? () => `root:${rootPath}` : activeOwnerScopeKey,
      });
      stores.set(key, current);
    }
    return current;
  }

  function readBotChatSettingsState(options?: { rootPath?: string }): OverrideSettingsState<BotChatSettings> {
    const store = currentStore(options?.rootPath);
    store.invalidateIfChanged();
    return store.readState();
  }

  async function writeBotChatSettings(
    patch: { followUpBehavior: unknown },
    options?: { rootPath?: string },
  ): Promise<OverrideSettingsState<BotChatSettings>> {
    const parsed = parseBotFollowUpBehavior(patch.followUpBehavior);
    if (!parsed) {
      throw new Error('followUpBehavior must be follow, queue, or steer');
    }
    const store = currentStore(options?.rootPath);
    if (parsed === DEFAULT_BOT_CHAT_SETTINGS.followUpBehavior) {
      await store.resetAtomic();
    } else {
      await store.writePatchAtomic({ followUpBehavior: parsed }, { preserveDefaults: true });
    }
    ports.log.info('Bot chat setting written', { followUpBehavior: parsed });
    return store.readState();
  }

  return {
    readBotChatSettingsState,
    writeBotChatSettings,
  };
}

const store = createBotChatSettingsStore({
  legacyUserDataDir: () => app.getPath('userData'),
  log,
});

export const {
  readBotChatSettingsState,
  writeBotChatSettings,
} = store;
