import { z } from 'zod';
import { SUPPORTED_LOCALES } from './locale.js';
import type { DataOwnerPushStamp } from './dataOwnerPush.js';

export const USER_PROMPT_MAX_LENGTH = 8000;
export const USER_PROMPT_SETTING = 'app-preferences:user-prompt';
export const BUDDY_HANDOFF_RULES_MAX_LENGTH = 8000;
export const BUDDY_HANDOFF_RULES_SETTING = 'app-preferences:buddy-handoff-rules';
export const userPromptRequestSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('read') }),
  z.strictObject({ operation: z.literal('migrate'), value: z.string().max(USER_PROMPT_MAX_LENGTH) }),
  z.strictObject({ operation: z.literal('save'), value: z.string().max(USER_PROMPT_MAX_LENGTH), revision: z.string().min(1).max(100) }),
]);
export type UserPromptRequest = z.infer<typeof userPromptRequestSchema>;
export interface UserPromptSnapshot {
  value: string | null;
  revision: string;
}
export const buddyHandoffRulesRequestSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('read') }),
  z.strictObject({ operation: z.literal('save'), value: z.string().max(BUDDY_HANDOFF_RULES_MAX_LENGTH), revision: z.string().min(1).max(100) }),
  z.strictObject({ operation: z.literal('reset'), revision: z.string().min(1).max(100) }),
]);
export type BuddyHandoffRulesRequest = z.infer<typeof buddyHandoffRulesRequestSchema>;
export type BuddyHandoffRulesSyncScope = 'account-cloud' | 'account-local';
export interface BuddyHandoffRulesSnapshot {
  value: string | null;
  revision: string;
  syncScope: BuddyHandoffRulesSyncScope;
  synced: boolean;
}

export const APP_PREFERENCE_REQUEST = 'app-preferences:request';
export const APP_SETTINGS_CHANGED = 'app-settings:changed';
export const APP_PREFERENCE_REPLY = 'app-preferences:reply';
export const appPreferenceSchema = z.strictObject({
  theme: z.enum(['system', 'light', 'dark']).optional(),
  themeFamily: z.string().min(1).max(256).optional(),
  language: z.enum(['system', ...SUPPORTED_LOCALES]).optional(),
  notifications: z.boolean().optional(),
  sendShortcut: z.enum(['enter', 'smart', 'modifier-enter']).optional(),
  followUpBehavior: z.enum(['queue', 'steer']).optional(),
  webLinks: z.enum(['external', 'sidebar']).optional(),
  localLinks: z.enum(['external', 'sidebar']).optional(),
  streamFade: z.enum(['on', 'off']).optional(),
  messageNavigation: z.boolean().optional(),
  showIgnoredDirectories: z.boolean().optional(),
  homeUsageDashboard: z.boolean().optional(),
  promptRecommendations: z.boolean().optional(),
  worktreeModelNaming: z.boolean().optional(),
  sidebarPinned: z.enum(['text', 'card', 'list']).optional(),
  sidebarTasks: z.enum(['text', 'list']).optional(),
  feishuNotifications: z.boolean().optional(),
  swallowActivationClick: z.boolean().optional(),
  networkDebug: z.boolean().optional(),
});
export type AppPreferencePatch = z.infer<typeof appPreferenceSchema>;
export interface AppPreferenceRequest {
  requestId: string;
  ownerStamp: DataOwnerPushStamp;
  expiresAt: number;
  operation: 'get' | 'update' | 'reset' | 'model-visibility' | 'refresh-themes' | 'model-engine' | 'user-prompt' | 'model-effort';
  modelVisibility?: { target: { providerId: string; agent: 'claude-code' | 'codex' | 'pi'; modelId: string }; visible: boolean | null; defaultEnabled?: boolean };
  modelEngine?: { providerId: string; modelId: string; agent: 'cc' | 'codex' | 'pi' | null };
  userPrompt?: string;
  expectedUserPrompt?: string;
  modelEffort?: { agent: 'claude-code' | 'codex' | 'pi'; providerId: string; modelId: string; effort: string | null };
  patch?: AppPreferencePatch;
  expected?: AppPreferencePatch;
}
export interface AppPreferenceReply {
  requestId: string;
  ok: boolean;
  code?: 'CONFLICT';
  state?: Required<AppPreferencePatch>;
  themeFamilies?: string[];
  modelVisibility?: { visible: boolean; customized: boolean };
  modelEngines?: Record<string, 'cc' | 'codex' | 'pi'>;
  userPrompt?: string;
  modelEfforts?: Record<string, Record<string, string>>;
}
export interface AppPreferenceControlBridge {
  userPrompt(owner: DataOwnerPushStamp, request: UserPromptRequest): Promise<UserPromptSnapshot>;
  buddyHandoffRules(owner: DataOwnerPushStamp, request: BuddyHandoffRulesRequest): Promise<BuddyHandoffRulesSnapshot>;
  onSettingsChanged(listener: (event: { section: string; ownerStamp: DataOwnerPushStamp }) => void): () => void;
  onRequest(listener: (request: AppPreferenceRequest) => void): () => void;
  reply(reply: AppPreferenceReply): void;
}
