import { isBuddyActivityCheckpoint } from '../../../shared/buddyActivity.js';
import type { ChatMessage } from '@/lib/makerChatStore';

export function mergeAgentBotActivityMessages(
  conversation: readonly ChatMessage[],
  lane: readonly ChatMessage[],
): ChatMessage[] {
  const interactions = lane.filter(message =>
    message.systemCardType === 'auto-resume' || message.role === 'ask_user' || message.role === 'plan_review' || message.role === 'error' ||
    (message.role === 'tool_use' && message.toolName === 'update_plan' &&
      !message.replyToClientId?.startsWith('agent-bot-activity-review:') &&
      !isBuddyActivityCheckpoint(message.replyToClientId)));
  return [...conversation, ...interactions].sort((left, right) =>
    (Date.parse(left.createdAt ?? '') || 0) - (Date.parse(right.createdAt ?? '') || 0));
}
