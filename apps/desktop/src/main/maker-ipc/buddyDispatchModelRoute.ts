import type { BotModelRoute } from '../../shared/botModelChain.js';
import type { SendToSessionExecutionOverrides } from './sendToSessionExecutionConfig.js';

export type DispatchEngineKind = 'claude-code' | 'codex' | 'pi' | 'acp';

export interface BuddyDispatchSendParams {
  execution?: Omit<SendToSessionExecutionOverrides, 'agentKind'> & { agentKind?: DispatchEngineKind };
  modelGroup?: string;
  agentDeviceId?: null;
}

/**
 * 将伙伴派发执行任务模型配置转换为 `sendToSessionInternal` 的创建路由参数。
 * 未配置（route 为 null）时返回空对象，保持沿用伙伴当前模型。
 */
export function resolveBuddyDispatchSendParams(
  route: BotModelRoute | null,
  options?: { requireLocal?: boolean },
): BuddyDispatchSendParams {
  if (!route) {
    return options?.requireLocal ? { agentDeviceId: null } : {};
  }
  if (options?.requireLocal && route.agentDeviceId) {
    return { agentDeviceId: null };
  }
  const effort = route.effort?.trim()
    ? (route.effort.trim() as SendToSessionExecutionOverrides['effort'])
    : undefined;
  if (route.modelGroup) {
    const axes: BuddyDispatchSendParams['execution'] = {
      ...(effort !== undefined ? { effort } : {}),
      ...(route.fastMode !== undefined ? { fastMode: route.fastMode } : {}),
    };
    return {
      modelGroup: route.modelGroup,
      ...(Object.keys(axes).length > 0 ? { execution: axes } : {}),
    };
  }
  const agentKind: DispatchEngineKind = route.harness === 'claude' ? 'claude-code' : route.harness;
  return {
    agentDeviceId: null,
    execution: {
      agentKind,
      model: route.model,
      ...(route.providerId ? { providerId: route.providerId } : {}),
      ...(effort !== undefined ? { effort } : {}),
      fastMode: agentKind === 'acp' ? false : route.fastMode,
    },
  };
}
