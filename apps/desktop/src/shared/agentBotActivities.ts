import type { BuddyActivityView } from './buddyActivity';
import type { Message } from '../renderer/lib/ccAgent.types';

export function isAgentBotActivityInputId(clientId: string | null | undefined): boolean {
  return !!clientId && (clientId.startsWith('agent-bot-activity-input:') ||
    clientId.startsWith('agent-bot-activity-review:'));
}

export interface AgentBotActivityMessageCursor {
  createdAt: number;
  rowid: number;
}

export interface AgentBotActivityTranscript {
  messages: Message[];
  companionName: string;
  next: AgentBotActivityMessageCursor | null;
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
  transcript?: AgentBotActivityTranscript;
}

export interface AgentBotActivityQuery {
  sessionId: string;
  botId?: string;
  rootId?: string;
  olderThan?: { updatedAt: number; rootId: string };
  transcript?: { before?: AgentBotActivityMessageCursor };
}
