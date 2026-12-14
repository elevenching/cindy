import path from 'node:path';

import { normalizeBotModelRoute, type BotModelRoute } from '../../shared/botModelChain.js';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile } from './override-settings-file.js';

export interface AgentBotRouterModelSettings {
  bots: Record<string, BotModelRoute>;
}

const DEFAULTS: AgentBotRouterModelSettings = { bots: {} };
const BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function isAgentBotRouterModelRoute(
  route: BotModelRoute,
): route is BotModelRoute & { harness: 'claude' | 'codex' | 'pi'; fastMode: false } {
  return !route.agentDeviceId && !route.modelGroup && route.harness !== 'acp';
}

export function normalizeAgentBotRouterModelRoute(value: unknown): BotModelRoute | null {
  const route = normalizeBotModelRoute(value);
  if (!route || !isAgentBotRouterModelRoute(route)) return null;
  return {
    harness: route.harness,
    model: route.model,
    providerId: route.providerId,
    effort: route.effort,
    fastMode: false,
  };
}

export function normalizeAgentBotRouterModelSettings(raw: unknown): AgentBotRouterModelSettings {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const source = record.bots && typeof record.bots === 'object' && !Array.isArray(record.bots)
    ? record.bots as Record<string, unknown>
    : {};
  const bots: Record<string, BotModelRoute> = {};
  for (const [botId, value] of Object.entries(source)) {
    if (!BOT_ID.test(botId)) continue;
    const route = normalizeAgentBotRouterModelRoute(value);
    if (route) bots[botId] = route;
  }
  return { bots };
}

function settingsFilePath(rootPath: string): string {
  return path.join(rootPath, 'agent-bot-router-model-settings.json');
}

export function createAgentBotRouterModelStore(ports: {
  legacyUserDataDir(): string;
  log: { info(message: string, meta: Record<string, unknown>): void; warn(message: string, meta: Record<string, unknown>): void };
}) {
  const stores = new Map<string, ReturnType<typeof createOverrideSettingsFile<AgentBotRouterModelSettings>>>();

  function currentStore(rootPath?: string) {
    const ownerRoot = rootPath
      ?? (getActiveAppSession().dataOwnerId ? ownerScopedUserDataPath() : null);
    const key = ownerRoot ?? '<global>';
    let current = stores.get(key);
    if (!current) {
      current = createOverrideSettingsFile<AgentBotRouterModelSettings>({
        filePath: () => settingsFilePath(ownerRoot ?? ports.legacyUserDataDir()),
        defaults: DEFAULTS,
        normalize: normalizeAgentBotRouterModelSettings,
        log: ports.log,
        label: 'agent-bot-router-model',
        scopeKey: rootPath ? () => `root:${rootPath}` : activeOwnerScopeKey,
      });
      stores.set(key, current);
    }
    return current;
  }

  function readBotRouterModel(botId: string, options?: { rootPath?: string }): BotModelRoute | null {
    if (!BOT_ID.test(botId)) return null;
    const store = currentStore(options?.rootPath);
    store.invalidateIfChanged();
    return store.readState().value.bots[botId] ?? null;
  }

  async function writeBotRouterModel(
    botId: string,
    value: unknown,
    options?: { rootPath?: string; assertWritable?: () => void },
  ): Promise<BotModelRoute> {
    if (!BOT_ID.test(botId)) throw new Error('Invalid Agent Bot identity for the main-chat model');
    const route = normalizeAgentBotRouterModelRoute(value);
    if (!route) throw new Error('The main-chat model must be a local Codex, Claude Code, or Pi model');
    await currentStore(options?.rootPath).updateAtomic((current) => {
      if (JSON.stringify(current.value.bots[botId]) === JSON.stringify(route)) return null;
      return { bots: { ...current.value.bots, [botId]: route } };
    }, {
      preserveDefaults: true,
      ...(options?.assertWritable ? { assertWritable: options.assertWritable } : {}),
    });
    ports.log.info('Agent Bot main-chat model written', {
      botId,
      harness: route.harness,
      model: route.model,
    });
    return route;
  }

  async function resetBotRouterModel(
    botId: string,
    options?: { rootPath?: string; assertWritable?: () => void },
  ): Promise<void> {
    if (!BOT_ID.test(botId)) throw new Error('Invalid Agent Bot identity for the main-chat model');
    await currentStore(options?.rootPath).updateAtomic((current) => {
      if (!Object.hasOwn(current.value.bots, botId)) return null;
      const bots = { ...current.value.bots };
      delete bots[botId];
      return { bots };
    }, {
      preserveDefaults: true,
      ...(options?.assertWritable ? { assertWritable: options.assertWritable } : {}),
    });
    ports.log.info('Agent Bot main-chat model reset', { botId });
  }

  return {
    readBotRouterModel,
    writeBotRouterModel,
    resetBotRouterModel,
  };
}
