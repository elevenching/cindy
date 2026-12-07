import type { ChatMessage } from '@/lib/makerChatStore';

export function mergeAgentBotActivityMessages(
  conversation: readonly ChatMessage[],
  lane: readonly ChatMessage[],
): ChatMessage[] {
  // A lane message has no public publication identity. Keep the native decisions
  // and failures, which are owned and rendered by the lane's session controller.
  const interactions = lane.filter(message =>
    message.systemCardType === 'auto-resume' || message.role === 'ask_user' || message.role === 'plan_review' || message.role === 'error' ||
    (message.role === 'tool_use' && message.toolName === 'update_plan' &&
      !message.replyToClientId?.startsWith('agent-bot-activity-review:')));
  return [...conversation, ...interactions].sort((left, right) =>
    (Date.parse(left.createdAt ?? '') || 0) - (Date.parse(right.createdAt ?? '') || 0));
}
