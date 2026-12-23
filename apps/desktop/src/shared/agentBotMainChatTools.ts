export const AGENT_BOT_MAIN_CHAT_TOOL_NAMES = [
  'manage_goal',
  'dispatch_task',
  'read_reference',
  'search_reference',
  'control_goal',
  'open_task',
  'submit_follow_ups',
] as const;

export const AGENT_BOT_MAIN_CHAT_READ_TOOL_NAMES = [
  'read_reference',
  'search_reference',
] as const;

export const AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES = [
  'manage_goal',
  'dispatch_task',
  'control_goal',
  'open_task',
  'submit_follow_ups',
] as const;

export type AgentBotMainChatToolName = typeof AGENT_BOT_MAIN_CHAT_TOOL_NAMES[number];
export type AgentBotMainChatActionToolName = typeof AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES[number];

const ALLOWED_TOOL_NAME_SET = new Set<string>(AGENT_BOT_MAIN_CHAT_TOOL_NAMES);

export function isAllowedDurableDiscriminatorTools(tools: readonly { name: string }[]): boolean {
  if (tools.length === 0) return true;
  if (tools.length > AGENT_BOT_MAIN_CHAT_TOOL_NAMES.length) return false;
  const seen = new Set<string>();
  for (const tool of tools) {
    if (!ALLOWED_TOOL_NAME_SET.has(tool.name) || seen.has(tool.name)) return false;
    seen.add(tool.name);
  }
  return true;
}

export const LEGACY_AGENT_BOT_THREAD_LANE_FROZEN = true;

export function assertLegacyAgentBotThreadLaneCreationAllowed(): never {
  throw new Error('Legacy agent-bot-activity thread lanes are frozen; use direct execution sessions.');
}
