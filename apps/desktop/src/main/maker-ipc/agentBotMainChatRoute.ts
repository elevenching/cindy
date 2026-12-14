import type { BotModelRoute } from '../../shared/botModelChain.js';
import { AgentBotRouterModelUnavailable } from './agentBotRoutingRuntime.js';
import type { SendToSessionExecutionConfig } from './sendToSessionExecutionConfig.js';

export type AgentBotDiscriminatorRoute = {
  agentKind: 'acp' | 'claude-code' | 'codex' | 'pi';
  providerId: string;
  model: string;
  effort: string;
};

export async function resolveAgentBotMainChatRoute(options: {
  configured: BotModelRoute | null;
  resolve(selection: {
    agentKind: 'claude-code' | 'codex' | 'pi';
    model: string;
    providerId: string | null;
    effort?: string;
  }): Promise<SendToSessionExecutionConfig | null>;
  unavailableMessage(model: string): string;
}): Promise<AgentBotDiscriminatorRoute | null> {
  const { configured } = options;
  if (!configured) return null;
  const unavailable = () => new AgentBotRouterModelUnavailable(
    configured.model,
    options.unavailableMessage(configured.model),
  );
  const agentKind = configured.harness === 'claude' ? 'claude-code' : configured.harness;
  if (agentKind === 'acp' || configured.agentDeviceId) throw unavailable();
  const resolved = await options.resolve({
    agentKind,
    model: configured.model,
    providerId: configured.providerId,
    ...(configured.effort ? { effort: configured.effort } : {}),
  }).catch(() => null);
  if (!resolved?.providerId || resolved.agentKind !== agentKind || resolved.model !== configured.model) {
    throw unavailable();
  }
  return {
    agentKind,
    providerId: resolved.providerId,
    model: resolved.model,
    effort: resolved.effort ?? '',
  };
}
