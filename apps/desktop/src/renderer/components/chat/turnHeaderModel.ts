import type { TFunction } from 'i18next';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineKeyFromProviderId,
  type PluginEngineView,
} from '../../../shared/pluginEngines';
import type { TurnExecutionModelMeta } from '@/lib/ccAgent.types';
import type { ChatMessage } from '@/lib/makerChatStore';
import { localizedModelName } from '@/lib/modelDisplayNames';
import { formatModelShort } from '@/lib/usageFormat';
import type { TurnUsageDetails } from '../../../shared/turnUsageDetails';
import {
  messageTs,
  renderItemEndMs,
  renderItemStartMs,
  type MessageRenderItem,
  type RenderItem,
  type TurnStatusRenderItem,
  type WorkGroupChildItem,
} from './messageWorkGroups';

export type NormalizedTurnAgentKind = 'cc' | 'codex' | 'pi' | 'acp';

export interface TurnExecutionModelOption {
  id: string;
  name?: string;
  displayName?: string;
}

export interface TurnExecutionProviderInfo {
  id: string;
  name?: string | null;
  models?:
    | Partial<Record<'claude-code' | 'codex' | 'pi', readonly TurnExecutionModelOption[]>>
    | readonly TurnExecutionModelOption[];
  subscriptionDisplayModels?:
    | Partial<Record<'claude-code' | 'codex' | 'pi', readonly TurnExecutionModelOption[]>>
    | readonly TurnExecutionModelOption[];
}

export interface TurnExecutionContext {
  /** Current session agentKind ('cc' | 'claude-code' | 'codex' | 'pi' | 'acp'). */
  agentKind?: string | null;
  /** Current session model id. */
  model?: string | null;
  /** Current session providerId (including acp-plugin:... for ACP engines). */
  providerId?: string | null;
  /** Loaded plugin engines for resolving ACP engine names and model display names. */
  pluginEngines?: readonly PluginEngineView[];
  /** Loaded provider catalog for resolving built-in/custom model display names. */
  providers?: readonly TurnExecutionProviderInfo[];
  /** Extra model descriptors (e.g. from useAgentCapabilities) when absent from providers. */
  builtinModels?: readonly TurnExecutionModelOption[];
}

export interface TurnHeaderDescriptor {
  userClientId: string;
  userMessage: ChatMessage;
  executorLabel: string | null;
  modelLabel: string | null;
  isLatestTurn: boolean;
  isRunning: boolean;
  /** Wall-clock start epoch ms for this turn's user message or earliest response item. */
  startMs: number | null;
  /** Authoritative turn wall clock from turnUsageDetails.turnDurationMs when persisted. */
  persistedTurnDurationMs: number | null;
  /** Timestamp-derived span from turn start to last settled response item (fallback for ACP / legacy turns). */
  computedSpanDurationMs: number | null;
}

export interface TurnHeaderProjection {
  turnStatusByUserClientId: Map<string, TurnHeaderDescriptor>;
  activeRunningTurn: TurnHeaderDescriptor | null;
  /** Index in post-insert RenderItem array for the active running turn's user message item. */
  activeUserRenderKey: string | null;
}

export function formatTurnClockDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function normalizeTurnAgentKind(kind: string | null | undefined): NormalizedTurnAgentKind | null {
  if (typeof kind !== 'string') return null;
  const trimmed = kind.trim();
  if (trimmed === 'acp') return 'acp';
  if (trimmed === 'codex') return 'codex';
  if (trimmed === 'pi') return 'pi';
  if (trimmed === 'cc' || trimmed === 'claude-code') return 'cc';
  return null;
}

function wireAgentKeyForKind(kind: NormalizedTurnAgentKind | null): 'claude-code' | 'codex' | 'pi' | null {
  if (kind === 'codex') return 'codex';
  if (kind === 'pi') return 'pi';
  if (kind === 'cc') return 'claude-code';
  return null;
}

function findMatchingPluginEngine(
  engines: readonly PluginEngineView[] | undefined,
  providerId: string | null | undefined,
): PluginEngineView | null {
  if (!engines?.length || !providerId) return null;
  const key = pluginEngineKeyFromProviderId(providerId);
  return (
    engines.find(
      (engine) => engine.providerId === providerId || (key !== null && engine.key === key),
    ) ?? null
  );
}

function collectProviderModelLists(
  provider: TurnExecutionProviderInfo,
  wireKey: 'claude-code' | 'codex' | 'pi' | null,
): readonly TurnExecutionModelOption[][] {
  const lists: TurnExecutionModelOption[][] = [];
  const pushBuckets = (buckets: TurnExecutionProviderInfo['models']) => {
    if (!buckets) return;
    if (Array.isArray(buckets)) {
      lists.push([...buckets]);
      return;
    }
    const record = buckets as Partial<Record<'claude-code' | 'codex' | 'pi', readonly TurnExecutionModelOption[]>>;
    if (wireKey && Array.isArray(record[wireKey])) {
      lists.push([...record[wireKey]!]);
    }
    for (const key of ['claude-code', 'codex', 'pi'] as const) {
      if (key !== wireKey && Array.isArray(record[key])) {
        lists.push([...record[key]!]);
      }
    }
  };
  pushBuckets(provider.models);
  pushBuckets(provider.subscriptionDisplayModels);
  return lists;
}

function resolveBuiltinModelDisplayName(
  modelId: string,
  agentKind: NormalizedTurnAgentKind | null,
  providerId: string | null,
  sessionExecution: TurnExecutionContext | undefined,
  t: TFunction,
): string {
  const wireKey = wireAgentKeyForKind(agentKind);
  const providers = sessionExecution?.providers ?? [];
  const orderedProviders = providerId
    ? [
        ...providers.filter((provider) => provider.id === providerId),
        ...providers.filter((provider) => provider.id !== providerId),
      ]
    : providers;

  for (const provider of orderedProviders) {
    for (const list of collectProviderModelLists(provider, wireKey)) {
      const matched = list.find((item) => item.id === modelId);
      const rawLabel = matched?.displayName?.trim() || matched?.name?.trim();
      if (rawLabel) return localizedModelName(rawLabel, t);
    }
  }

  for (const item of sessionExecution?.builtinModels ?? []) {
    if (item.id === modelId) {
      const rawLabel = item.displayName?.trim() || item.name?.trim();
      if (rawLabel) return localizedModelName(rawLabel, t);
    }
  }

  return formatModelShort(modelId);
}

export function resolveTurnExecutionIdentity({
  executionModel,
  turnAssistantModel,
  inferredAgentKind,
  preferSessionFallback = false,
  sessionExecution,
  t,
}: {
  executionModel?: TurnExecutionModelMeta;
  turnAssistantModel?: string | null;
  inferredAgentKind?: NormalizedTurnAgentKind | null;
  /** For an active/optimistic latest turn without persisted executionModel, prefer current session route. */
  preferSessionFallback?: boolean;
  sessionExecution?: TurnExecutionContext;
  t: TFunction;
}): { executorLabel: string | null; modelLabel: string | null } {
  const sessionKind = normalizeTurnAgentKind(sessionExecution?.agentKind);
  const resolvedKind =
    normalizeTurnAgentKind(executionModel?.agentKind) ??
    (preferSessionFallback ? sessionKind : null) ??
    inferredAgentKind ??
    sessionKind;

  const sameKindAsSession = resolvedKind !== null && resolvedKind === sessionKind;
  const resolvedProviderId =
    executionModel?.providerId !== undefined
      ? executionModel.providerId
      : sameKindAsSession
        ? (sessionExecution?.providerId ?? null)
        : null;

  const resolvedModelId =
    executionModel?.model ??
    (preferSessionFallback && sameKindAsSession ? sessionExecution?.model : null) ??
    turnAssistantModel ??
    (sameKindAsSession ? sessionExecution?.model : null) ??
    null;

  let executorLabel: string | null = null;
  if (resolvedKind === 'acp') {
    const matchedEngine = findMatchingPluginEngine(sessionExecution?.pluginEngines, resolvedProviderId);
    executorLabel = matchedEngine?.name || t('newChat.pluginEngines.genericName');
  } else if (resolvedKind === 'codex') {
    executorLabel = 'Codex';
  } else if (resolvedKind === 'pi') {
    executorLabel = 'Pi';
  } else if (resolvedKind === 'cc') {
    executorLabel = 'Claude Code';
  }

  let modelLabel: string | null = null;
  if (resolvedModelId && resolvedModelId.trim()) {
    const trimmedModel = resolvedModelId.trim();
    if (resolvedKind === 'acp') {
      if (trimmedModel === PLUGIN_ENGINE_DEFAULT_MODEL) {
        modelLabel = t('newChat.pluginEngines.defaultModel');
      } else {
        const matchedEngine = findMatchingPluginEngine(sessionExecution?.pluginEngines, resolvedProviderId);
        const engineDisplayName = matchedEngine?.models.find((m) => m.id === trimmedModel)?.displayName;
        modelLabel = engineDisplayName || formatModelShort(trimmedModel);
      }
    } else {
      modelLabel = resolveBuiltinModelDisplayName(
        trimmedModel,
        resolvedKind,
        resolvedProviderId,
        sessionExecution,
        t,
      );
    }
  }

  return { executorLabel, modelLabel };
}

export function isTurnBoundaryUserItem(item: RenderItem): item is MessageRenderItem {
  return (
    item.type === 'message' &&
    item.message.role === 'user' &&
    !item.pending &&
    !item.message.isSyntheticTrigger &&
    !item.message.systemCardType &&
    item.message.delivery !== 'steer' &&
    !item.message.blockedByGhost
  );
}

function isTurnResponseItem(item: RenderItem): boolean {
  if (item.type === 'message') {
    if (item.pending) return false;
    if (item.message.role === 'user') return false;
    if (item.message.systemCardType) return false;
    return true;
  }
  return (
    item.type === 'work_group' ||
    item.type === 'tool_segment' ||
    item.type === 'agent_task' ||
    item.type === 'ghost_card' ||
    item.type === 'tool_media' ||
    item.type === 'agent_plan'
  );
}

function collectTurnAssistantMetadata(
  item: RenderItem | WorkGroupChildItem,
  userTurnUsageDetailsByAssistantId: ReadonlyMap<string, TurnUsageDetails> | undefined,
  out: {
    persistedTurnDurationMs: number | null;
    turnAssistantModel: string | null;
  },
): void {
  if (item.type === 'work_group') {
    for (const child of item.children) {
      collectTurnAssistantMetadata(child, userTurnUsageDetailsByAssistantId, out);
    }
    return;
  }
  if (item.type !== 'message') return;
  const msg = item.message;
  if (msg.role !== 'assistant' || msg.systemCardType) return;

  const candidateUsage = userTurnUsageDetailsByAssistantId?.get(msg.clientId) ?? msg.turnUsageDetails;
  const duration = candidateUsage?.turnDurationMs ?? msg.turnUsageDetails?.turnDurationMs;
  if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
    out.persistedTurnDurationMs =
      out.persistedTurnDurationMs === null ? duration : Math.max(out.persistedTurnDurationMs, duration);
  }
  if (!out.turnAssistantModel) {
    const model =
      candidateUsage?.model ??
      msg.turnUsageDetails?.model ??
      (msg.parentToolUseId ? undefined : msg.model);
    if (typeof model === 'string' && model.trim()) {
      out.turnAssistantModel = model.trim();
    }
  }
}

export function buildTurnHeaderProjection({
  items,
  isSessionStreaming,
  userTurnUsageDetailsByAssistantId,
  sessionExecution,
  t,
}: {
  items: readonly RenderItem[];
  isSessionStreaming: boolean;
  userTurnUsageDetailsByAssistantId?: ReadonlyMap<string, TurnUsageDetails>;
  sessionExecution?: TurnExecutionContext;
  t: TFunction;
}): TurnHeaderProjection {
  const turnStatusByUserClientId = new Map<string, TurnHeaderDescriptor>();
  const userIndices: number[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (isTurnBoundaryUserItem(items[index])) {
      userIndices.push(index);
    }
  }

  if (userIndices.length === 0) {
    return {
      turnStatusByUserClientId,
      activeRunningTurn: null,
      activeUserRenderKey: null,
    };
  }

  // Track engine switches chronologically so turns preceding a switch keep their older engine fallback.
  const inferredAgentKindAtIndex: Array<NormalizedTurnAgentKind | null> = new Array(items.length).fill(null);
  let runningKind: NormalizedTurnAgentKind | null = null;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (
      item.type === 'message' &&
      item.message.systemCardType === 'agent-switch' &&
      item.message.systemCardData?.modelOnly !== true
    ) {
      const toKind = normalizeTurnAgentKind(
        typeof item.message.systemCardData?.toAgentKind === 'string'
          ? item.message.systemCardData.toAgentKind
          : null,
      );
      if (toKind) runningKind = toKind;
    }
    inferredAgentKindAtIndex[index] = runningKind;
  }

  let activeRunningTurn: TurnHeaderDescriptor | null = null;
  let activeUserRenderKey: string | null = null;

  for (let turnIdx = 0; turnIdx < userIndices.length; turnIdx += 1) {
    const userItemIndex = userIndices[turnIdx];
    const nextUserItemIndex = turnIdx + 1 < userIndices.length ? userIndices[turnIdx + 1] : items.length;
    const userItem = items[userItemIndex] as MessageRenderItem;
    const userMsg = userItem.message;
    const isLatestTurn = turnIdx === userIndices.length - 1;
    const isRunning = isSessionStreaming && isLatestTurn;

    const turnSlice = items.slice(userItemIndex + 1, nextUserItemIndex);
    const hasResponseItems = turnSlice.some(isTurnResponseItem);
    if (!isRunning && !hasResponseItems) continue;

    const userStartMs = messageTs(userMsg);
    let earliestResponseMs: number | null = null;
    let latestResponseEndMs: number | null = null;
    let singleWorkGroupDurationMs: number | null = null;
    let workGroupCount = 0;

    const assistantMeta = {
      persistedTurnDurationMs: null as number | null,
      turnAssistantModel: null as string | null,
    };

    for (const turnItem of turnSlice) {
      collectTurnAssistantMetadata(turnItem, userTurnUsageDetailsByAssistantId, assistantMeta);
      if (turnItem.type === 'work_group') {
        workGroupCount += 1;
        if (typeof turnItem.durationMs === 'number' && Number.isFinite(turnItem.durationMs)) {
          singleWorkGroupDurationMs = turnItem.durationMs;
        }
      }
      if (!isTurnResponseItem(turnItem)) continue;
      const itemStart = renderItemStartMs(turnItem);
      if (itemStart !== null) {
        earliestResponseMs = earliestResponseMs === null ? itemStart : Math.min(earliestResponseMs, itemStart);
      }
      const itemEnd = renderItemEndMs(turnItem);
      if (itemEnd !== null) {
        latestResponseEndMs = latestResponseEndMs === null ? itemEnd : Math.max(latestResponseEndMs, itemEnd);
      }
    }

    const startMs = userStartMs ?? earliestResponseMs;
    const computedSpanDurationMs =
      startMs !== null && latestResponseEndMs !== null && latestResponseEndMs >= startMs
        ? latestResponseEndMs - startMs
        : workGroupCount === 1 && singleWorkGroupDurationMs !== null
          ? singleWorkGroupDurationMs
          : null;

    const { executorLabel, modelLabel } = resolveTurnExecutionIdentity({
      executionModel: userMsg.executionModel,
      turnAssistantModel: assistantMeta.turnAssistantModel,
      inferredAgentKind: inferredAgentKindAtIndex[userItemIndex],
      preferSessionFallback: isLatestTurn && isRunning,
      sessionExecution,
      t,
    });

    const descriptor: TurnHeaderDescriptor = {
      userClientId: userMsg.clientId,
      userMessage: userMsg,
      executorLabel,
      modelLabel,
      isLatestTurn,
      isRunning,
      startMs,
      persistedTurnDurationMs: assistantMeta.persistedTurnDurationMs,
      computedSpanDurationMs,
    };
    turnStatusByUserClientId.set(userMsg.clientId, descriptor);
    if (isRunning) {
      activeRunningTurn = descriptor;
      activeUserRenderKey = userItem.key;
    }
  }

  return {
    turnStatusByUserClientId,
    activeRunningTurn,
    activeUserRenderKey,
  };
}

export function insertTurnStatusItems(
  items: readonly RenderItem[],
  turnStatusByUserClientId: ReadonlyMap<string, TurnHeaderDescriptor>,
): RenderItem[] {
  if (turnStatusByUserClientId.size === 0) return [...items];
  const out: RenderItem[] = [];
  for (const item of items) {
    out.push(item);
    if (isTurnBoundaryUserItem(item) && turnStatusByUserClientId.has(item.message.clientId)) {
      const statusItem: TurnStatusRenderItem = {
        type: 'turn_status',
        key: `turn-status-${item.message.clientId}`,
        userClientId: item.message.clientId,
      };
      out.push(statusItem);
    }
  }
  return out;
}
