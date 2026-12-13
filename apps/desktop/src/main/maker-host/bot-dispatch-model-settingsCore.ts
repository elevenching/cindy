import path from 'node:path';
import {
  normalizeBotModelChain,
  type BotModelRoute,
} from '../../shared/botModelChain.js';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile, type OverrideSettingsState } from './override-settings-file.js';

export interface BotDispatchModelSettings {
  modelChain: BotModelRoute[];
}

const DEFAULTS: BotDispatchModelSettings = { modelChain: [] };

function settingsFilePath(rootPath: string): string {
  return path.join(rootPath, 'bot-dispatch-model-settings.json');
}

function isLocalDispatchRoute(route: BotModelRoute): boolean {
  return !route.agentDeviceId;
}

function normalize(raw: unknown): BotDispatchModelSettings {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const modelChain = normalizeBotModelChain(record.modelChain).filter(isLocalDispatchRoute);
  return { modelChain };
}

export function createBotDispatchModelStore(ports: {
  legacyUserDataDir(): string;
  isCustomModelGroup(groupId: string): boolean;
  log: { info(message: string, meta: Record<string, unknown>): void; warn(message: string, meta: Record<string, unknown>): void };
}) {
  const stores = new Map<
    string,
    ReturnType<typeof createOverrideSettingsFile<BotDispatchModelSettings>>
  >();

  function applyModelGroupTuning(value: BotDispatchModelSettings): BotDispatchModelSettings {
    const route = value.modelChain[0];
    if (!route?.modelGroup || !ports.isCustomModelGroup(route.modelGroup)) return value;
    return { modelChain: [{ ...route, effort: '', fastMode: false }] };
  }

  function currentStore(rootPath?: string) {
    const ownerRoot = rootPath
      ?? (getActiveAppSession().dataOwnerId ? ownerScopedUserDataPath() : null);
    const key = ownerRoot ?? '<global>';
    let current = stores.get(key);
    if (!current) {
      current = createOverrideSettingsFile<BotDispatchModelSettings>({
        filePath: () => settingsFilePath(ownerRoot ?? ports.legacyUserDataDir()),
        defaults: DEFAULTS,
        normalize,
        log: ports.log,
        label: 'bot-dispatch-model',
        scopeKey: rootPath ? () => `root:${rootPath}` : activeOwnerScopeKey,
      });
      stores.set(key, current);
    }
    return current;
  }

  function readBotDispatchModelSettingsState(
    options?: { rootPath?: string },
  ): OverrideSettingsState<BotDispatchModelSettings> {
    const store = currentStore(options?.rootPath);
    store.invalidateIfChanged();
    const state = store.readState();
    const hasRoute = state.value.modelChain.length > 0;
    return {
      ...state,
      value: applyModelGroupTuning(state.value),
      isCustomized: state.isCustomized && hasRoute,
    };
  }

  function readEffectiveBotDispatchRoute(
    options?: { rootPath?: string },
  ): BotModelRoute | null {
    const state = readBotDispatchModelSettingsState(options);
    return state.isCustomized ? (state.value.modelChain[0] ?? null) : null;
  }

  async function writeBotDispatchModelSettings(
    modelChain: unknown,
    options?: { rootPath?: string },
  ): Promise<OverrideSettingsState<BotDispatchModelSettings>> {
    const rawRoutes = normalizeBotModelChain(modelChain);
    if (rawRoutes.length === 0) {
      throw new Error('Buddy dispatch model must contain a valid route');
    }
    if (rawRoutes.some((route) => !isLocalDispatchRoute(route))) {
      throw new Error('Buddy dispatch model must use a local route');
    }
    const store = currentStore(options?.rootPath);
    const settings = applyModelGroupTuning({ modelChain: rawRoutes });
    await store.writePatchAtomic(settings, { preserveDefaults: true });
    ports.log.info('Bot dispatch model setting written', {
      harness: rawRoutes[0]?.harness,
      model: rawRoutes[0]?.model,
      effort: settings.modelChain[0]?.effort ?? '',
    });
    return readBotDispatchModelSettingsState(options);
  }

  async function resetBotDispatchModelSettings(
    options?: { rootPath?: string },
  ): Promise<OverrideSettingsState<BotDispatchModelSettings>> {
    const owner = activeOwnerScopeKey();
    await currentStore(options?.rootPath).resetAtomic();
    if (!options?.rootPath && activeOwnerScopeKey() !== owner) {
      throw new Error('Bot dispatch model settings owner changed');
    }
    ports.log.info('Bot dispatch model setting reset', {});
    return readBotDispatchModelSettingsState(options);
  }

  return {
    readBotDispatchModelSettingsState,
    readEffectiveBotDispatchRoute,
    writeBotDispatchModelSettings,
    resetBotDispatchModelSettings,
  };
}
