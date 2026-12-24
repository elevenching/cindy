import type { ProviderView } from '@cindy/model-providers';
import { AgentBotRouterModelUnavailable } from './agentBotRoutingRuntime.js';
import type { OrcaWorkerProviderRoutingContext } from './orcaWorkerCreationService.js';
import type { SendToSessionExecutionConfig } from './sendToSessionExecutionConfig.js';

export type AgentBotDiscriminatorRoute = {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  providerId: string;
  model: string;
  effort: string;
};

export type AgentBotMainChatSelection = {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  providerId: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast';
};

type ParticipantRoutes = Pick<OrcaWorkerProviderRoutingContext, 'availability'>;

export function createAgentBotParticipantModels(
  snapshot: () => Promise<ParticipantRoutes>,
  discover: () => Promise<ParticipantRoutes>,
  warn: () => void,
) {
  let refresh: Promise<unknown> | undefined;
  return async ({ agentKind, model, providerId }: {
    agentKind: string; model?: string | null; providerId?: string | null;
  }, purpose: 'context' | 'dispatch') => {
    const kind = agentKind === 'cc' ? 'claude-code' : agentKind;
    const current = model ? [model] : [];
    if (!providerId || (kind !== 'claude-code' && kind !== 'codex' && kind !== 'pi')) return current;
    const routes = purpose === 'dispatch' ? await discover() : await snapshot().catch(() => undefined);
    if (purpose === 'context') {
      refresh ??= Promise.resolve().then(discover).catch(warn).finally(() => { refresh = undefined; });
    }
    const choices = routes?.availability[kind]?.find(source => source.id === providerId)?.models ?? [];
    return [...new Set([...current, ...choices])].slice(0, 64);
  };
}

export function selectAgentBotMainChatSelection(
  profiles: {
    effective?: AgentBotMainChatSelection | null;
    pendingMutation?: {
      profile?: AgentBotMainChatSelection | null;
    } | null;
  } | null | undefined,
  fallback: AgentBotMainChatSelection,
): AgentBotMainChatSelection {
  const active = profiles?.pendingMutation?.profile ?? profiles?.effective;
  if (!active) return fallback;
  return {
    agentKind: active.agentKind,
    model: active.model || fallback.model,
    providerId: active.providerId ?? fallback.providerId,
    effort: active.effort ?? fallback.effort,
    fastMode: active.fastMode ?? fallback.fastMode,
  };
}

export function resolveAgentBotModelImageSupport(
  providers: readonly Pick<ProviderView, 'id' | 'removed' | 'models'>[],
  route: Pick<AgentBotDiscriminatorRoute, 'agentKind' | 'providerId' | 'model'>,
): boolean {
  if (route.agentKind === 'acp') return false;
  const provider = providers.find(item => item.id === route.providerId && !item.removed);
  const model = provider?.models?.[route.agentKind]?.find(item => item.id === route.model);
  if (!model) return false;
  if (model.supportsImageInput !== undefined) return model.supportsImageInput === true;
  return model.modalities?.input?.includes('image') === true;
}

export async function resolveAgentBotMainChatRoute(options: {
  selected: AgentBotMainChatSelection | null;
  resolveBuiltin(selection: {
    agentKind: 'claude-code' | 'codex' | 'pi';
    model: string;
    providerId: string | null;
    effort?: string;
  }): Promise<SendToSessionExecutionConfig | null>;
  resolvePlugin(selection: {
    model: string;
    providerId: string;
    effort?: string;
  }): Promise<{ providerId: string; model: string; effort: string } | null>;
  unavailableMessage(model: string): string;
}): Promise<AgentBotDiscriminatorRoute> {
  const { selected } = options;
  const modelLabel = selected?.model ?? '';
  const unavailable = () => new AgentBotRouterModelUnavailable(modelLabel, options.unavailableMessage(modelLabel));
  if (!selected?.model) throw unavailable();
  if (selected.agentKind === 'acp') {
    const providerId = selected.providerId?.trim();
    if (!providerId || providerId !== selected.providerId) throw unavailable();
    const resolved = await options.resolvePlugin({
      model: selected.model,
      providerId,
      ...(selected.effort ? { effort: selected.effort } : {}),
    }).catch(() => null);
    if (!resolved?.providerId || resolved.providerId !== providerId || resolved.model !== selected.model) {
      throw unavailable();
    }
    return {
      agentKind: 'acp',
      providerId: resolved.providerId,
      model: resolved.model,
      effort: resolved.effort ?? '',
    };
  }
  const agentKind = selected.agentKind;
  if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi') throw unavailable();
  const resolved = await options.resolveBuiltin({
    agentKind,
    model: selected.model,
    providerId: selected.providerId,
    ...(selected.effort ? { effort: selected.effort } : {}),
  }).catch(() => null);
  if (!resolved?.providerId || resolved.agentKind !== agentKind || resolved.model !== selected.model) {
    throw unavailable();
  }
  return {
    agentKind,
    providerId: resolved.providerId,
    model: resolved.model,
    effort: resolved.effort ?? '',
  };
}
