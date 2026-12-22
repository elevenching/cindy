import fs from 'node:fs/promises';
import path from 'node:path';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { makerToDbEngineKind } from '../../shared/agentKindConversion.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfileVersions, botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import { unbindModelGroupSession } from '../model-groups/sessionBindings.js';
import { readBotProfileFolder, writeBotProfileFolder } from './botProfileFolder.js';
import {
  normalizeLegacyAgentBotRouterModelSettings,
  planAgentBotMainChatModelMigration,
  type AgentBotMainChatMigrationBot,
} from './agentBotMainChatModelMigrationCore.js';

const LEGACY_FILE = 'agent-bot-router-model-settings.json';

export function legacyAgentBotMainChatModelPath(ownerRoot: string): string {
  return path.join(ownerRoot, LEGACY_FILE);
}

export async function readLegacyAgentBotRouterModels(ownerRoot: string): Promise<{
  exists: boolean;
  valid: boolean;
  bots: Record<string, BotModelRoute>;
}> {
  const file = legacyAgentBotMainChatModelPath(ownerRoot);
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, valid: true, bots: {} };
    return { exists: true, valid: false, bots: {} };
  }
  try {
    return { exists: true, valid: true, bots: normalizeLegacyAgentBotRouterModelSettings(JSON.parse(raw)).bots };
  } catch {
    return { exists: true, valid: false, bots: {} };
  }
}

const migrations = new Map<string, Promise<void>>();

export async function migrateAgentBotMainChatModel(options: {
  ownerRoot: string;
  assertCurrent?: () => void;
  onProfileChanged?: (botId: string) => void;
  onSessionPatched?: (sessionId: string, patch: Record<string, unknown>) => void;
}): Promise<void> {
  const previous = migrations.get(options.ownerRoot);
  if (previous) {
    await previous;
    return;
  }
  const run = runAgentBotMainChatModelMigration(options);
  migrations.set(options.ownerRoot, run);
  try {
    await run;
  } catch (error) {
    migrations.delete(options.ownerRoot);
    throw error;
  }
}

async function runAgentBotMainChatModelMigration(options: {
  ownerRoot: string;
  assertCurrent?: () => void;
  onProfileChanged?: (botId: string) => void;
  onSessionPatched?: (sessionId: string, patch: Record<string, unknown>) => void;
}): Promise<void> {
  options.assertCurrent?.();
  const legacy = await readLegacyAgentBotRouterModels(options.ownerRoot);
  const client = getDbClient();
  const db = client.drizzle;
  const rows = await db.select({
    botId: botProfiles.id,
    status: botProfiles.status,
    currentVersion: botProfiles.currentVersion,
    capabilitiesJson: botProfileVersions.capabilitiesJson,
    sessionId: sessions.id,
    agentKind: sessions.agentKind,
    model: sessions.model,
    providerId: sessions.providerId,
    effort: sessions.effort,
    fastMode: sessions.fastMode,
  }).from(botProfiles)
    .innerJoin(botProfileVersions, and(
      eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion),
    ))
    .leftJoin(botSessionLinks, and(
      eq(botSessionLinks.botId, botProfiles.id),
      eq(botSessionLinks.role, 'canonical'),
      isNull(botSessionLinks.archivedAt),
    ))
    .leftJoin(sessions, and(
      eq(sessions.id, botSessionLinks.sessionId),
      eq(sessions.status, 'active'),
      eq(sessions.source, 'bot'),
      isNull(sessions.remoteHostId),
      isNull(sessions.agentDeviceId),
    ))
    .where(ne(botProfiles.status, 'archived'));
  options.assertCurrent?.();
  const byBot = new Map<string, AgentBotMainChatMigrationBot>();
  for (const row of rows) {
    let capabilities: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.capabilitiesJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) capabilities = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const existing = byBot.get(row.botId);
    if (existing?.session && !row.sessionId) continue;
    byBot.set(row.botId, {
      botId: row.botId,
      currentVersion: row.currentVersion,
      capabilities,
      session: row.sessionId && row.agentKind && row.model ? {
        sessionId: row.sessionId,
        agentKind: row.agentKind,
        model: row.model,
        providerId: row.providerId,
        effort: row.effort ?? '',
        fastMode: row.fastMode === 'ultrafast' ? 'ultrafast' : row.fastMode === true,
      } : null,
    });
  }
  const plan = planAgentBotMainChatModelMigration({
    legacyRoutes: legacy.valid ? legacy.bots : {},
    bots: [...byBot.values()],
  });
  options.assertCurrent?.();
  for (const update of plan.sessionUpdates) {
    const route = update.route;
    const patch = {
      agentKind: makerToDbEngineKind(route.harness === 'claude' ? 'claude-code' : route.harness),
      model: route.model,
      providerId: route.providerId,
      effort: (route.effort ?? '') as typeof sessions.$inferInsert['effort'],
      fastMode: (route.fastMode === 'ultrafast' ? 'ultrafast' : route.fastMode === true) as typeof sessions.$inferInsert['fastMode'],
      scheduledModelBaseline: null,
      pendingModelChoice: null,
    };
    await db.update(sessions).set(patch).where(eq(sessions.id, update.sessionId));
    unbindModelGroupSession(update.sessionId);
    options.onSessionPatched?.(update.sessionId, patch);
  }
  options.assertCurrent?.();
  for (const update of plan.profileUpdates) {
    await db.update(botProfileVersions).set({ capabilitiesJson: update.capabilitiesJson }).where(and(
      eq(botProfileVersions.botId, update.botId),
      eq(botProfileVersions.version, update.currentVersion),
    ));
    try {
      const folder = await readBotProfileFolder(options.ownerRoot, update.botId);
      if (Object.prototype.hasOwnProperty.call(folder.config, 'modelGroup')) {
        const { modelGroup: _modelGroup, ...config } = folder.config;
        await writeBotProfileFolder(options.ownerRoot, update.botId, { config }, options.assertCurrent);
      }
    } catch {
      options.assertCurrent?.();
    }
    options.onProfileChanged?.(update.botId);
  }
  options.assertCurrent?.();
  if (legacy.exists && legacy.valid) {
    await fs.rm(legacyAgentBotMainChatModelPath(options.ownerRoot), { force: true });
  }
}
