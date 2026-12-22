import { normalizeBotModelRoute, type BotModelRoute } from '../../shared/botModelChain.js';

export interface LegacyAgentBotRouterModelSettings {
  bots: Record<string, BotModelRoute>;
}

const BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function normalizeLegacyAgentBotRouterModelSettings(raw: unknown): LegacyAgentBotRouterModelSettings {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const source = record.bots && typeof record.bots === 'object' && !Array.isArray(record.bots)
    ? record.bots as Record<string, unknown>
    : {};
  const bots: Record<string, BotModelRoute> = {};
  for (const [botId, value] of Object.entries(source)) {
    if (!BOT_ID.test(botId)) continue;
    const route = normalizeBotModelRoute(value);
    if (route) bots[botId] = route;
  }
  return { bots };
}

export interface AgentBotMainChatMigrationSession {
  sessionId: string;
  agentKind: string;
  model: string;
  providerId: string | null;
  effort: string;
  fastMode: boolean | 'ultrafast';
}

export interface AgentBotMainChatMigrationBot {
  botId: string;
  currentVersion: number;
  capabilities: Record<string, unknown>;
  session: AgentBotMainChatMigrationSession | null;
}

export interface PlannedAgentBotSessionRouteUpdate {
  botId: string;
  sessionId: string;
  route: BotModelRoute;
}

export interface PlannedAgentBotProfileUpdate {
  botId: string;
  currentVersion: number;
  capabilitiesJson: string;
  broadcastPatch: Record<string, unknown>;
}

function normalizeEffort(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function botRouteFromSession(session: AgentBotMainChatMigrationSession | null): BotModelRoute | null {
  if (!session?.model) return null;
  const harness = session.agentKind === 'cc' ? 'claude'
    : session.agentKind === 'claude' || session.agentKind === 'codex'
      || session.agentKind === 'pi' || session.agentKind === 'acp'
      ? session.agentKind : null;
  if (!harness) return null;
  return {
    harness,
    model: session.model,
    providerId: session.providerId?.trim() || null,
    effort: normalizeEffort(session.effort),
    fastMode: session.fastMode === 'ultrafast' ? 'ultrafast' : session.fastMode === true,
  };
}

function routeHasLegacyGroup(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return 'modelGroup' in (value as Record<string, unknown>);
}

function hasLegacyProfileModelResidue(capabilities: Record<string, unknown>): boolean {
  if (Object.prototype.hasOwnProperty.call(capabilities, 'modelGroup')) return true;
  if (routeHasLegacyGroup(capabilities.modelOverride)) return true;
  for (const key of ['modelChain', 'modelChainOverride'] as const) {
    const value = capabilities[key];
    if (Array.isArray(value) && value.some(routeHasLegacyGroup)) return true;
  }
  return false;
}

export function profileCapabilitiesForMainChatRoute(
  capabilities: Record<string, unknown>,
  route: BotModelRoute,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...capabilities };
  delete next.modelGroup;
  if (Object.prototype.hasOwnProperty.call(next, 'agentDeviceId')) next.agentDeviceId = null;
  next.harness = route.harness;
  next.model = route.model;
  next.providerId = route.providerId;
  next.effort = route.effort ?? '';
  next.fastMode = route.fastMode;
  next.modelOverride = {
    model: route.model,
    providerId: route.providerId,
    effort: route.effort ?? '',
    fastMode: route.fastMode,
  };
  next.modelChain = [route];
  next.modelChainOverride = [route];
  return next;
}

export function planAgentBotMainChatModelMigration(input: {
  legacyRoutes: Record<string, BotModelRoute>;
  bots: readonly AgentBotMainChatMigrationBot[];
}): {
  sessionUpdates: PlannedAgentBotSessionRouteUpdate[];
  profileUpdates: PlannedAgentBotProfileUpdate[];
} {
  const sessionUpdates: PlannedAgentBotSessionRouteUpdate[] = [];
  const profileUpdates: PlannedAgentBotProfileUpdate[] = [];
  for (const bot of input.bots) {
    const legacy = input.legacyRoutes[bot.botId] ?? null;
    const session = bot.session;
    if (legacy && session) {
      sessionUpdates.push({ botId: bot.botId, sessionId: session.sessionId, route: legacy });
    }
    if (bot.capabilities.workMode !== 'agent-duplex') continue;
    const target = legacy ?? botRouteFromSession(session);
    if (!target) continue;
    if (!hasLegacyProfileModelResidue(bot.capabilities)) continue;
    const next = profileCapabilitiesForMainChatRoute(bot.capabilities, target);
    const capabilitiesJson = JSON.stringify(next);
    if (capabilitiesJson === JSON.stringify(bot.capabilities)) continue;
    profileUpdates.push({
      botId: bot.botId,
      currentVersion: bot.currentVersion,
      capabilitiesJson,
      broadcastPatch: {
        harness: next.harness,
        model: next.model,
        providerId: next.providerId,
        effort: next.effort,
        fastMode: next.fastMode,
        modelChain: next.modelChain,
        modelChainOverride: next.modelChainOverride,
        modelOverride: next.modelOverride,
        modelGroup: null,
      },
    });
  }
  return { sessionUpdates, profileUpdates };
}
