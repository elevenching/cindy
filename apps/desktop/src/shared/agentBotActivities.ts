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
  archivedAt?: number;
}

export interface AgentBotActivityQuery {
  sessionId: string;
  rootId?: string;
  /** Archive pages use the archive timestamp for the cursor. */
  olderThan?: { updatedAt: number; rootId: string };
  archived?: boolean;
}

export type AgentBotActivityArchiveRequest = { sessionId: string; rootId: string } & (
  { action: 'archive'; updatedAt: number } | { action: 'restore' }
);
export type AgentBotActivityArchiveResult = 'ok' | 'busy' | 'changed';
