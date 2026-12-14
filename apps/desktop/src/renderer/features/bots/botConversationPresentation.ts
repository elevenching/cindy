import { collapseLegacyIdleGapCards, groupTeammateProcess, isSteerUserRow } from '@cindy/maker-shared/message-render';
import { isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import { hasRichAnswer } from '@cindy/maker-shared/rich-answer';
import { extractToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';
import { botTaskResultKey, readBotCollaborationMeta } from '@cindy/maker-shared/botCollaboration';
import { HISTORY_GAP_SPLIT_MS } from '@/lib/historyGap';
import { collectBotTurnContinuations } from '@cindy/maker-shared/botTimeline';
import { hasVisibleHistoryResult, readBuddyDispatchReceipt } from '@cindy/maker-shared/message-window';
import { BUDDY_ACTIVITY_RESULT_PREFIX, readBuddyCheckpointIdentity, buddyActivityExecReceiptKind, buddyActivityToolOutcome, isBuddyActivityAcpCommand, isPrivateBuddyActivityProcess, isSendToSession, readBuddyActivityCall, readBuddyCheckpointContinuation, readSessionHandoffReceipt, readToolPayload, isQuietBuddyActivityAcpCommandResult } from '../../../shared/buddyActivity';
import type { ChatMessage } from '@/lib/makerChatStore';
import {
  isCompletedAssistantMessage,
  renderItemStartMs,
  renderItemEndMs,
  type MessageRenderItem,
  type RenderItem,
  type WorkGroupChildItem,
} from '@/components/chat/messageWorkGroups';

type WorkGroupItem = Extract<RenderItem, { type: 'work_group' }>;

function itemSpanStartMs(item: RenderItem): number | null {
  if (item.type === 'work_group') {
    if (typeof item.startedAtMs === 'number' && Number.isFinite(item.startedAtMs)) {
      return item.startedAtMs;
    }
    return renderItemStartMs(item);
  }
  return renderItemStartMs(item);
}

function itemSpanEndMs(item: RenderItem): number | null {
  if (item.type === 'work_group') {
    const childEnd = renderItemEndMs(item);
    const recordedEnd =
      typeof item.startedAtMs === 'number' && Number.isFinite(item.startedAtMs)
      && typeof item.durationMs === 'number' && Number.isFinite(item.durationMs)
        ? item.startedAtMs + Math.max(0, item.durationMs)
        : null;
    if (recordedEnd !== null && childEnd !== null) return Math.max(recordedEnd, childEnd);
    return recordedEnd ?? childEnd;
  }
  return renderItemEndMs(item);
}

export function botTurnContinuations(items: readonly RenderItem[]): ReadonlySet<string> {
  return collectBotTurnContinuations(items, item => ({
    kind: item.type === 'work_group' ? 'process'
      : item.type === 'message' ? item.message.role === 'assistant' && !item.message.systemCardType ? 'reply'
        : ['bot-session-task', 'bot-session-task-result', 'bot-session-task-message', 'bot-direct-message']
          .includes(item.message.systemCardType ?? '') ? 'artifact' : 'boundary'
      : item.type === 'fork_origin' ? 'boundary' : 'artifact',
    completed: isProse(item) && item.message.turnCompleted === true,
    start: itemSpanStartMs(item),
    end: itemSpanEndMs(item),
  }));
}

export function latestBotAvatarItemKey(
  items: readonly RenderItem[],
  continuations: ReadonlySet<string>,
): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.type === 'message' && item.message.role === 'user') return null;
    if (continuations.has(item.key)) continue;
    if (item.type === 'work_group') return item.key;
    if (item.type === 'message' && item.message.role === 'assistant' && !item.message.systemCardType) return item.key;
  }
  return null;
}

export function botTimeGroupRows(
  items: readonly RenderItem[],
  groups: ReadonlyMap<string, number>,
  continuations: ReadonlySet<string>,
): ReadonlyMap<string, number> {
  const timestamps = new Map<string, number>();
  if (groups.size === 0) return timestamps;
  let processKey: string | null = null;
  for (const item of items) {
    if (item.type === 'work_group') {
      if (!processKey || !continuations.has(item.key)) processKey = item.key;
      continue;
    }
    if (item.type !== 'message') continue;
    const { role } = item.message;
    const reply = isProse(item);
    const timestamp = groups.get(item.message.clientId);
    if (timestamp !== undefined) {
      const key = reply && continuations.has(item.key) ? processKey ?? item.key : item.key;
      timestamps.set(key, timestamp);
    }
    if (timestamp !== undefined || reply || role === 'user') processKey = null;
  }
  return timestamps;
}

export function botUnreadBoundaryItemKey(
  items: readonly RenderItem[],
  unreadClientId: string | null,
  continuations: ReadonlySet<string>,
): string | null {
  if (!unreadClientId) return null;
  let ownerKey: string | null = null;
  for (const item of items) {
    const portraitRow = item.type === 'work_group' || isProse(item);
    if (portraitRow && (ownerKey === null || !continuations.has(item.key))) ownerKey = item.key;
    if (item.type === 'message' && item.message.clientId === unreadClientId) {
      return (portraitRow ? ownerKey : null) ?? item.key;
    }
  }
  return null;
}

function isProse(item: RenderItem): item is MessageRenderItem {
  return item.type === 'message' && item.message.role === 'assistant'
    && !item.message.systemCardType;
}

function hasAttachments(message: ChatMessage): boolean {
  return Boolean(message.images?.length || message.files?.length);
}

function expandWorkGroups(items: readonly RenderItem[]): RenderItem[] {
  return items.flatMap((item): RenderItem[] =>
    item.type === 'work_group' && (item.children.length > 0 || !item.deferred)
      ? expandWorkGroups(item.children) : [item]);
}

function visibleBotWorkItems<T extends RenderItem>(items: readonly T[], inspectUnknown = false): T[] {
  const visible: T[] = [];
  for (const item of items) {
    if (isProse(item) && (item.message.botPrivateReply || !hasWorkContent(item))) continue;
    if (item.type === 'message' && item.message.role === 'thinking' && isPrivateBuddyActivityProcess(item.message)) continue;
    if (item.type === 'agent_task' && item.toolCall && isPrivateBuddyActivityProcess(item.toolCall)
      && buddyActivityToolOutcome(item.result) !== 'failure') continue;
    if (item.type === 'tool_segment') {
      const toolCalls = item.toolCalls.filter(message => {
        if (!isPrivateBuddyActivityProcess(message)) return true;
        const output = item.resultMap.get(message.clientId);
        const outcome = buddyActivityToolOutcome(output, message.toolName);
        if (isBuddyActivityAcpCommand(message)) {
          if (outcome === 'success') return hasVisibleHistoryResult(output);
          return !isQuietBuddyActivityAcpCommandResult(output);
        }
        return outcome === 'failure' || hasVisibleHistoryResult(output) || (inspectUnknown && outcome !== 'success')
          || (isSendToSession(message) && readSessionHandoffReceipt(output) !== null)
          || (readBuddyActivityCall(message)?.action === 'continue'
            && !!readBuddyCheckpointContinuation(message.replyToClientId, output))
          || (message.toolName === 'exec' && buddyActivityExecReceiptKind(output) === 'unresolved');
      });
      if (toolCalls.length > 0) visible.push(toolCalls.length === item.toolCalls.length ? item : { ...item, toolCalls });
      continue;
    }
    if (item.type === 'work_group') {
      const children = visibleBotWorkItems(item.children, inspectUnknown || Boolean(item.deferred && !item.deferred.quietBuddyActivity));
      if (children.length === 0) {
        const { deferred } = item;
        const knownEmpty = !deferred || (deferred.quietBuddyActivity === true && !deferred.failed);
        if (knownEmpty) {
          if (item.isStreaming && (deferred || item.children.length)) {
            visible.push({ ...item, children, deferred: undefined });
          }
          continue;
        }
      }
      visible.push(children.length === item.children.length && children.every((child, index) => child === item.children[index])
        ? item : { ...item, children });
      continue;
    }
    visible.push(item);
  }
  return visible;
}

function withoutProcessFolds(items: readonly RenderItem[]): RenderItem[] {
  if (!items.some(item => item.type === 'work_group' && item.openTail !== undefined)) return items as RenderItem[];
  return items.flatMap((item): RenderItem[] =>
    item.type === 'work_group' && item.openTail !== undefined ? item.children : [item]);
}

export function simplifyBotRenderItems(
  items: readonly RenderItem[],
  isStreaming: boolean,
  _visibleGeneratedFileKeys?: ReadonlySet<string>,
  tailReplyIds?: ReadonlySet<string>,
  keepHiddenBoundaries = false,
): RenderItem[] {
  const result: RenderItem[] = [];
  let window: RenderItem[] = [];
  let previousEnd: number | null = null;
  for (const item of visibleBotWorkItems(withoutProcessFolds(items), isStreaming)) {
    const start = itemSpanStartMs(item);
    const end = itemSpanEndMs(item);
    const userBoundary = item.type === 'message' && item.message.role === 'user';
    if (!userBoundary && previousEnd !== null && start !== null
      && start - previousEnd > HISTORY_GAP_SPLIT_MS) {
      result.push(...projectWindow(window, tailReplyIds, keepHiddenBoundaries));
      window = [];
    }
    window.push(item);
    if (userBoundary) previousEnd = end ?? previousEnd;
    else if (end !== null) previousEnd = previousEnd === null ? end : Math.max(previousEnd, end);
  }
  result.push(...projectWindow(window, tailReplyIds, keepHiddenBoundaries));
  const attached = new Set(result.flatMap(item => item.type === 'message'
    && item.message.role === 'assistant' && item.message.turnCompleted === true && item.message.content.trim()
    ? (item.message.botTaskResults ?? []).map(botTaskResultKey) : []));
  const lastSealedIndex = result.findLastIndex(item => isProse(item) && isCompletedAssistantMessage(item.message));
  const lastUserIndex = result.findLastIndex(item => item.type === 'message'
    && item.message.role === 'user' && item.message.delivery !== 'steer');
  const fallbackReceipts: RenderItem[] = [];
  const visible = result.filter((item, index) => {
    if (item.type !== 'message' || item.message.systemCardType !== 'bot-session-task-result') return true;
    const card = readBotCollaborationMeta(item.message.systemCardData);
    if (!card?.result) return true;
    if (attached.has(botTaskResultKey(card))) return false;
    if (index < Math.max(lastSealedIndex, lastUserIndex)) return true;
    if (!isStreaming) fallbackReceipts.push(item);
    return false;
  });
  return [...visible, ...fallbackReceipts];
}

function checkpointWorkSource(item: RenderItem): string | undefined {
  if (item.type === 'tool_segment') {
    const first = item.toolCalls[0];
    return first && isPrivateBuddyActivityProcess(first) ? first.replyToClientId : undefined;
  }
  if (item.type === 'work_group') return item.children.map(checkpointWorkSource).find(Boolean);
  if (item.type === 'agent_task' && item.toolCall && isPrivateBuddyActivityProcess(item.toolCall)) {
    return item.toolCall.replyToClientId;
  }
}

function splitCheckpointWork(item: RenderItem): RenderItem[] {
  if (item.type === 'work_group' && !item.deferred && checkpointWorkSource(item)) {
    return item.children.flatMap(splitCheckpointWork);
  }
  if (item.type !== 'tool_segment' || item.toolCalls.length < 2
    || !item.toolCalls.some(isPrivateBuddyActivityProcess)) return [item];
  const segments: RenderItem[] = [];
  let start = 0;
  while (start < item.toolCalls.length) {
    const first = item.toolCalls[start]!;
    const source = isPrivateBuddyActivityProcess(first) ? first.replyToClientId : undefined;
    let end = start + 1;
    while (end < item.toolCalls.length) {
      const call = item.toolCalls[end]!;
      if ((isPrivateBuddyActivityProcess(call) ? call.replyToClientId : undefined) !== source) break;
      end++;
    }
    if (end === item.toolCalls.length && start === 0) return [item];
    segments.push({ ...item, key: start === 0 ? item.key : `tools-${first.clientId}`,
      toolCalls: item.toolCalls.slice(start, end) });
    start = end;
  }
  return segments;
}

export function botProcessItems(
  items: readonly RenderItem[],
  isStreaming: boolean,
  tailReplyIds?: ReadonlySet<string>,
  showBuddyDispatch = false,
): RenderItem[] {
  const projected = simplifyBotRenderItems(items, isStreaming, undefined, tailReplyIds, true).flatMap(splitCheckpointWork);
  const publishedActivities = new Set<string>();
  const supersededNotices = new Set<RenderItem>();
  for (let i = projected.length - 1; i >= 0; i--) {
    const item = projected[i]!;
    if (!isProse(item) || item.message.isStreaming || !item.message.content.trim()) continue;
    const { clientId, buddyParallel } = item.message;
    if (clientId.startsWith(BUDDY_ACTIVITY_RESULT_PREFIX)) {
      publishedActivities.add(clientId.slice(BUDDY_ACTIVITY_RESULT_PREFIX.length).split(':')[0]!);
    } else if (buddyParallel?.surface === 'agent-duplex' && buddyParallel.messageKind === 'attention'
      && clientId.startsWith('buddy-parallel-progress:')
      && publishedActivities.has(clientId.slice('buddy-parallel-progress:'.length).split(':')[0]!)) {
      supersededNotices.add(item);
    }
  }
  const currentItems = projected.filter(item => !supersededNotices.has(item));
  const addressed = new Set<RenderItem>();
  let sealed = false;
  for (let i = currentItems.length - 1; i >= 0; i--) {
    const item = currentItems[i]!;
    if (!isProse(item) || item.message.assistantPhase === 'commentary') { sealed = false; continue; }
    sealed ||= isCompletedAssistantMessage(item.message) || item.message.assistantPhase === 'final_answer';
    if (sealed) addressed.add(item);
  }
  const lastUser = currentItems.findLastIndex(item => item.type === 'message' && item.message.role === 'user'
    && (isHiddenTurnBoundary(item) || (!item.message.isSyntheticTrigger && !item.message.systemCardType)));
  const lastCompleted = currentItems.findLastIndex(item => isProse(item) && isCompletedAssistantMessage(item.message));
  const liveItems = new Set(isStreaming ? currentItems.slice(Math.max(lastUser, lastCompleted) + 1) : []);
  return groupTeammateProcess(currentItems, {
    partition: checkpointWorkSource,
    children: item => item.type === 'work_group' ? item.children : undefined,
    isProgress: item => !addressed.has(item) && isProse(item) && !isCompletedAssistantMessage(item.message)
      && item.message.assistantPhase !== 'final_answer' && !item.message.explicitDelivery
      && !item.message.sourceGroup && !hasRichAnswer(item.message.content)
      && (item.message.assistantPhase === 'commentary' || (liveItems.has(item))),
    isRecovery: item => item.type === 'message' && ['auto-resume', 'context-rebuild'].includes(item.message.systemCardType ?? ''),
    start: itemSpanStartMs, end: itemSpanEndMs,
    isReply: isProse,
    isHiddenBoundary: isHiddenTurnBoundary,
    isBoundaryStart: item => item.type === 'message' && item.message.role === 'user'
      && !isSteerUserRow(item.message) && !item.message.systemCardType,
    streaming: item => item.type === 'work_group' ? item.isStreaming === true
      : liveItems.has(item),
    create: (children, key, streaming, start, end) => {
      const checkpoint = readBuddyCheckpointIdentity(checkpointWorkSource(children[0]!));
      return { type: 'work_group', teammateJournal: true, key,
        ...(checkpoint && publishedActivities.has(checkpoint.activityId) && { buddyCheckpointPublished: true }),
        ...(showBuddyDispatch && { buddyDispatch: buddyDispatchDisclosure(children) }),
        children: collapseLegacyIdleGapCards(children as WorkGroupChildItem[],
          child => child.type === 'message' ? child.message : undefined), isStreaming: streaming,
        ...(start !== null ? { startedAtMs: start } : {}),
        ...(start !== null && end !== null ? { durationMs: Math.max(0, end - start) } : {}) };
    },
  });
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function isDispatchToolLookup(call: ChatMessage, output: string | undefined): boolean {
  const input = asObject(call.toolInput);
  const name = call.toolName?.replace(/^mcp__/, 'mcp:').replace(/__/g, ':');
  return ((name === 'cindy_mcp_list_tools' && input?.server === 'cindy_helper' && input.tool === 'call_tool')
    || (name === 'mcp:cindy_helper:list_tools' && input?.name === 'buddy_activity'))
    && extractToolResultDiagnostics(output)?.ok === true;
}

interface BuddyDispatchAttempt {
  key?: string;
  title?: string;
  outcome: 'accepted' | 'pending' | 'rejected' | 'ambiguous';
  errorCode?: string;
}

function normalizedDispatchField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized || undefined;
}

function isDispatchRejectionResolved(
  attempts: readonly BuddyDispatchAttempt[],
  failedIndex: number,
): boolean {
  const failed = attempts[failedIndex]!;
  return attempts.some((candidate, index) => {
    if (candidate.outcome !== 'accepted' && candidate.outcome !== 'pending') return false;
    if (index < failedIndex) {
      return failed.errorCode === 'ACTIVITY_BUSY'
        && failed.key !== undefined
        && candidate.key === failed.key;
    }
    if (index === failedIndex) return false;
    if (failed.key !== undefined && candidate.key === failed.key) return true;
    if (failed.title !== undefined && candidate.title === failed.title) return true;
    return failed.key === undefined && failed.title === undefined;
  });
}

function dispatchErrorCode(output: unknown, fallback?: string): string | undefined {
  const raw = asObject(output)?.content ?? output;
  const payload = readToolPayload(raw);
  if (typeof payload?.errorCode === 'string') return payload.errorCode;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('<tool_use_error>') && trimmed.endsWith('</tool_use_error>')) {
      const inner = readToolPayload(trimmed.slice(16, -17).trim());
      if (typeof inner?.errorCode === 'string') return inner.errorCode;
    }
  }
  return fallback;
}

function buddyDispatchDisclosure(children: readonly RenderItem[]): WorkGroupItem['buddyDispatch'] {
  let hasDispatch = false;
  let hasOtherWork = false;
  const attempts: BuddyDispatchAttempt[] = [];
  const visit = (item: RenderItem) => {
    if (item.type === 'work_group') {
      hasOtherWork ||= Boolean(item.deferred && (!item.deferred.previewComplete
        || item.deferred.awaitingDetails || item.deferred.failed));
      item.children.forEach(visit);
    } else if (item.type === 'tool_segment') {
      for (const call of item.toolCalls) {
        const output = item.resultMap.get(call.clientId);
        const dispatch = readBuddyActivityCall(call);
        if (dispatch?.action !== 'dispatch') {
          hasOtherWork ||= !isDispatchToolLookup(call, output);
          continue;
        }
        const receipt = readBuddyDispatchReceipt(output);
        const settled = item.settledIds.has(call.clientId);
        const key = normalizedDispatchField(dispatch.key);
        const title = normalizedDispatchField(receipt?.title) ?? normalizedDispatchField(dispatch.title);
        hasDispatch ||= receipt !== undefined || !settled;
        if (receipt !== undefined) {
          attempts.push({ key, title, outcome: 'accepted' });
        } else if (!settled) {
          attempts.push({ key, title, outcome: 'pending' });
        } else {
          const diagnostics = extractToolResultDiagnostics(output);
          const rejected = diagnostics?.ok === false || diagnostics?.isError === true;
          attempts.push({
            key,
            title,
            outcome: rejected ? 'rejected' : 'ambiguous',
            errorCode: dispatchErrorCode(output, diagnostics?.errorCode),
          });
          hasOtherWork = true;
        }
      }
    } else if (item.type !== 'message' || (item.message.role !== 'assistant' && item.message.role !== 'thinking')) {
      hasOtherWork = true;
    }
  };
  children.forEach(visit);
  if (attempts.some((attempt, index) => attempt.outcome === 'rejected' && !isDispatchRejectionResolved(attempts, index))) {
    return 'failed';
  }
  return hasDispatch && !hasOtherWork ? 'quiet' : undefined;
}

export function latestSettledAssistantMs(items: readonly RenderItem[]): number {
  let latest = 0;
  for (const item of items) {
    if (item.type !== 'message') continue;
    const { message } = item;
    if (message.role !== 'assistant' || message.isStreaming) continue;
    const stamp = Date.parse(message.createdAt ?? '');
    if (Number.isFinite(stamp) && stamp > latest) latest = stamp;
  }
  return latest;
}

function hasWorkContent(item: RenderItem): boolean {
  if (item.type === 'work_group') return Boolean(item.deferred || (item.isStreaming && item.children.length === 0))
    || item.children.some(hasWorkContent);
  if (isProse(item)) return Boolean(item.message.content.trim()) || hasAttachments(item.message);
  return true;
}

function liftRepliesFromWorkGroup(
  group: WorkGroupItem,
  isReply: (message: ChatMessage) => boolean,
): RenderItem[] {
  if (!group.children.some((child) => isProse(child) && isReply(child.message))) return [group];
  const out: RenderItem[] = [];
  let pending: WorkGroupChildItem[] = [];
  let chunk = 0;
  let previousReplyEnd: number | null = null;
  const groupEnd = group.startedAtMs !== undefined && group.durationMs !== undefined
    ? group.startedAtMs + group.durationMs : null;
  const flush = (nextReply: MessageRenderItem | null) => {
    if (pending.length === 0) return;
    if (!group.deferred && pending.length === 1 && pending[0].type === 'work_group') {
      out.push(pending[0]);
    } else {
      const starts = pending.map(itemSpanStartMs).filter((ms): ms is number => ms !== null);
      const ends = pending.map(itemSpanEndMs).filter((ms): ms is number => ms !== null);
      const start = chunk === 0
        ? group.startedAtMs ?? (starts.length ? Math.min(...starts) : null)
        : previousReplyEnd ?? (starts.length ? Math.min(...starts) : null);
      const end = nextReply
        ? renderItemStartMs(nextReply)
        : groupEnd ?? (ends.length ? Math.max(...ends) : null);
      const durationMs = start !== null && end !== null && end >= start ? end - start : undefined;
      out.push({
        type: 'work_group',
        key: chunk === 0 ? group.key : `${group.key}~${pending[0].key}`,
        children: pending,
        isStreaming: group.isStreaming,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(start !== null ? { startedAtMs: start } : {}),
        ...(chunk === 0 && group.deferred ? { deferred: group.deferred } : {}),
      });
    }
    chunk += 1;
    pending = [];
  };
  for (const child of group.children) {
    if (isProse(child) && isReply(child.message)) {
      flush(child);
      out.push(child);
      previousReplyEnd = renderItemEndMs(child);
    } else {
      pending.push(child);
    }
  }
  flush(null);
  return out;
}

export function tailReplyClientIds(messages: readonly ChatMessage[]): ReadonlySet<string> {
  const ids = new Set<string>();
  let activityAfter = false;
  let superseded = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const hiddenBefore = message.hiddenThinkingBefore === true;
    const hiddenAfter = message.hiddenThinkingAfter === true;
    if (message.role === 'user') {
      if (isContinuationMessage(message)) {
        superseded = true;
      } else if (!isSteerUserRow(message)) {
        activityAfter = false;
        superseded = false;
      }
      if (hiddenBefore) activityAfter = true;
      continue;
    }
    if (hiddenAfter) {
      activityAfter = true;
      continue;
    }
    if (message.role === 'thinking' || message.role === 'tool_use' || message.role === 'tool_result') {
      activityAfter = true;
      continue;
    }
    if (message.role === 'assistant' && !activityAfter && !superseded
      && !message.parentToolUseId && !message.botPrivateReply && !message.systemCardType
      && message.content.trim() && !message.failedSamplingAttempt && !message.samplingAttemptPending
      && !(message.assistantPhase === 'commentary' && !message.explicitDelivery
        && !hasRichAnswer(message.content))) {
      ids.add(message.clientId);
    }
    if (hiddenBefore) activityAfter = true;
  }
  return ids;
}

function startsNewTurn(message: ChatMessage): boolean {
  return message.role === 'user' && !isSteerUserRow(message) && !isContinuationMessage(message);
}

function isHiddenTurnBoundary(item: RenderItem): boolean {
  return item.type === 'message' && item.message.isSyntheticTrigger === true && startsNewTurn(item.message);
}

function projectWindow(
  items: readonly RenderItem[],
  tailReplyIds: ReadonlySet<string> | undefined,
  keepHiddenBoundaries: boolean,
): RenderItem[] {
  const expanded = expandWorkGroups(items);
  const sealedAnswers = new Set<ChatMessage>();
  let sealedRun = false;
  for (let index = expanded.length - 1; index >= 0; index -= 1) {
    const item = expanded[index];
    if (!isProse(item) || !item.message.content.trim() || item.message.failedSamplingAttempt
      || item.message.assistantPhase === 'commentary') {
      sealedRun = false;
      continue;
    }
    sealedRun ||= isCompletedAssistantMessage(item.message);
    if (sealedRun) sealedAnswers.add(item.message);
  }
  const unloadedAfter = new Set<string>();
  let unknownAfter = false;
  const scanUnknown = (list: readonly RenderItem[]): void => {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const item = list[index]!;
      if (item.type === 'message' && startsNewTurn(item.message)) {
        unknownAfter = false;
        continue;
      }
      if (item.type === 'work_group') {
        if (item.deferred) {
          unknownAfter = true;
          continue;
        }
        scanUnknown(item.children);
        continue;
      }
      if (unknownAfter && item.type === 'message' && item.message.role === 'assistant') {
        unloadedAfter.add(item.message.clientId);
      }
    }
  };
  scanUnknown(items);
  const isAddressedReply = (message: ChatMessage) => Boolean(message.content.trim())
    && !message.failedSamplingAttempt
    && !(message.assistantPhase === 'commentary' && !message.explicitDelivery && !hasRichAnswer(message.content))
    && (hasRichAnswer(message.content) || message.assistantPhase === 'final_answer' || Boolean(message.sourceGroup)
      || Boolean(message.explicitDelivery) || isCompletedAssistantMessage(message) || sealedAnswers.has(message)
      || (tailReplyIds?.has(message.clientId) === true && !unloadedAfter.has(message.clientId)));
  const result: RenderItem[] = [];
  const lifted = items.flatMap((item) => item.type !== 'work_group' ? [item]
    : hasWorkContent(item) ? liftRepliesFromWorkGroup(item, isAddressedReply) : []);
  lifted.forEach((item) => {
    if (item.type === 'turn_changes') return;
    if (item.type === 'message' && item.message.role === 'thinking') return;
    if (item.type === 'message' && item.message.isSyntheticTrigger
      && !(keepHiddenBoundaries && isHiddenTurnBoundary(item))) return;
    if (isProse(item)) {
      if (!item.message.content.trim() && !hasAttachments(item.message) && !hasRichAnswer(item.message.content)) return;
      if (item.message.failedSamplingAttempt) return;
    }
    result.push(item);
  });
  return result;
}
