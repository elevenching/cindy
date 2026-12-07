import type { BuddyActivityView } from './buddyActivity';

export function isAgentBotActivityInternalInput(message: { role: string; clientId: string }) {
  return message.role === 'user' && (message.clientId.startsWith('agent-bot-activity-input:') ||
    message.clientId.startsWith('agent-bot-activity-review:'));
}

export interface AgentBotActivityItem {
  rootId: string;
  title: string;
  sessionId: string | null;
  updatedAt: number;
  state: 'waiting' | 'running' | 'completed' | 'failed';
  canSupplement: boolean;
  projects: BuddyActivityView[];
  executionSessionCount?: number;
}

export interface AgentBotActivityQuery {
  sessionId: string;
  rootId?: string;
  olderThan?: { updatedAt: number; rootId: string };
}
