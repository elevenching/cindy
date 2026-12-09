import { isBuddyActivityCheckpoint } from '../../../shared/buddyActivity.js';
import type { ChatMessage } from '@/lib/makerChatStore';

function isLegacyActivityReviewRow(message: ChatMessage): boolean {
  return message.replyToClientId?.startsWith('agent-bot-activity-review:') === true;
}

function isIncludedLaneMessage(message: ChatMessage): boolean {
  if (
    message.systemCardType === 'auto-resume'
    || message.systemCardType === 'context-rebuild'
    || message.systemCardType === 'input-handoff'
  ) {
    return true;
  }
  if (message.role === 'ask_user' || message.role === 'plan_review' || message.role === 'error') {
    return true;
  }
  if (message.role === 'assistant') {
    return Boolean(message.systemCardType);
  }
  if (message.role === 'thinking' || message.role === 'tool_result') {
    return !isLegacyActivityReviewRow(message);
  }
  if (message.role === 'tool_use') {
    return !isLegacyActivityReviewRow(message)
      && !(message.toolName === 'update_plan' && isBuddyActivityCheckpoint(message.replyToClientId));
  }
  return false;
}

function mergeTieBreakerRank(source: 'conversation' | 'lane', message: ChatMessage): number {
  if (source === 'conversation') {
    if (message.role === 'user') return 0;
    if (message.role === 'assistant') return 2;
    return 3;
  }
  if (message.role === 'ask_user' || message.role === 'plan_review' || message.role === 'error') {
    return 3;
  }
  if (message.role === 'assistant') return 2;
  return 1;
}

export function mergeAgentBotActivityMessages(
  conversation: readonly ChatMessage[],
  lane: readonly ChatMessage[],
): ChatMessage[] {
  const seen = new Set(conversation.map(message => message.clientId));
  const entries = [
    ...conversation.map((message, index) => ({ message, source: 'conversation' as const, index })),
    ...lane.filter(message => !seen.has(message.clientId) && isIncludedLaneMessage(message))
      .map((message, index) => ({ message, source: 'lane' as const, index: conversation.length + index })),
  ];
  entries.sort((left, right) => {
    const timeDiff = (Date.parse(left.message.createdAt ?? '') || 0) - (Date.parse(right.message.createdAt ?? '') || 0);
    if (timeDiff !== 0) return timeDiff;
    const rankDiff = mergeTieBreakerRank(left.source, left.message) - mergeTieBreakerRank(right.source, right.message);
    if (rankDiff !== 0) return rankDiff;
    return left.index - right.index;
  });
  return entries.map(entry => entry.message);
}
