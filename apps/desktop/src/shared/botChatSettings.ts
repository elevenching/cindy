export type BotFollowUpBehavior = 'follow' | 'queue' | 'steer';

export type EffectiveFollowUpBehavior = 'queue' | 'steer';

export interface BotChatSettings {
  followUpBehavior: BotFollowUpBehavior;
}

export const DEFAULT_BOT_CHAT_SETTINGS: BotChatSettings = {
  followUpBehavior: 'follow',
};

export function parseBotFollowUpBehavior(value: unknown): BotFollowUpBehavior | null {
  return value === 'follow' || value === 'queue' || value === 'steer' ? value : null;
}

export function normalizeBotFollowUpBehavior(value: unknown): BotFollowUpBehavior {
  return parseBotFollowUpBehavior(value) ?? DEFAULT_BOT_CHAT_SETTINGS.followUpBehavior;
}

export function resolveBotFollowUpBehavior(
  botBehavior: BotFollowUpBehavior,
  globalBehavior: EffectiveFollowUpBehavior,
): EffectiveFollowUpBehavior {
  return botBehavior === 'follow' ? globalBehavior : botBehavior;
}
