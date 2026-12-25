import type { BuddyActivityView } from './buddyActivity';
import type { Message } from '../renderer/lib/ccAgent.types';

export interface AgentBotActivityChange {
  botId: string;
  archiveChanged?: true;
  replyPreview?: { sessionId: string; inputId: string; text?: string };
}

export function isAgentBotActivityInputId(clientId: string | null | undefined): boolean {
  return !!clientId && (clientId.startsWith('agent-bot-activity-input:') ||
    clientId.startsWith('agent-bot-activity-review:') || clientId.startsWith('agent-bot-activity-signal:') ||
    clientId.startsWith('agent-bot-activity-evidence:') || clientId.startsWith('agent-bot-activity-collaboration:') ||
    clientId.startsWith('agent-bot-activity-coordination:') || clientId.startsWith('agent-bot-activity-closeout:'));
}

export interface AgentBotActivityMessageCursor {
  createdAt: number;
  rowid: number;
}

export interface AgentBotActivityTranscript {
  messages: Message[];
  companionName: string;
  next: AgentBotActivityMessageCursor | null;
  latestResult?: { clientId: string; summary: string; sessionId?: string };
}

export type AgentBotLifecyclePhase = 'pending' | 'cleaning' | 'archiving' | 'failed' | 'archived';
export type AgentBotLifecycleTrigger = 'main' | 'pinned' | 'activity' | 'button' | 'recovery';

export interface AgentBotActivityLifecycleBlocker {
  sessionId?: string;
  title?: string;
  code: string;
  detail?: string;
}

export interface AgentBotActivityLifecycle {
  version: 1;
  rootId: string;
  goal: 'archive';
  phase: AgentBotLifecyclePhase;
  requestId: string;
  trigger: AgentBotLifecycleTrigger;
  cleanup: boolean;
  sourceMessageId?: string;
  ownerText?: string;
  requestedAt: number;
  updatedAt: number;
  attempts: number;
  error?: string;
  blockers?: AgentBotActivityLifecycleBlocker[];
  receiptMessageId?: string;
  receiptPublishedAt?: number;
}

export interface AgentBotGoalLoopSummary {
  rootId: string;
  sourceInputId: string;
  requirement: 'deliver' | 'closeout' | 'closeout_and_archive';
  state: 'waiting_delivery' | 'deciding' | 'closing' | 'waiting_system' | 'waiting_user' | 'satisfied' | 'cancelled';
  phase: string;
  attempts: number;
  closeoutAttempts: number;
  retryAttempts: number;
  summary?: string;
  lastError?: string;
  updatedAt: number;
}

export interface AgentBotActivityItem {
  rootId: string;
  followUp?: { anchor: string; revision: number; state: 'active' | 'waiting' | 'paused' | 'met' | 'unconfirmed'; summary?: string };
  goalLoop?: AgentBotGoalLoopSummary;
  retainAfterReport?: true;
  title: string;
  description?: string;
  materials?: string[];
  executionTimes?: Record<string, { startedAt: number; updatedAt: number; resultClientId?: string }>;
  executionResult?: { anchor: string; publicationId?: string; sessionId?: string; clientId?: string; summary?: string };
  executionUpdated?: true;
  sessionId: string | null;
  updatedAt: number;
  state: 'waiting' | 'running' | 'reviewing' | 'completed' | 'failed';
  canSupplement: boolean;
  projects: BuddyActivityView[];
  executionSessionCount?: number;
  archivedAt?: number;
  failureReason?: string;
  closeout?: AgentBotActivityCloseout;
  closeoutInProgress?: boolean;
  closeoutWaitingForTask?: boolean;
  lifecycle?: Pick<AgentBotActivityLifecycle, 'phase' | 'goal' | 'requestId' | 'error' | 'blockers'>;
  inputRevision?: string;
  sourceClientId?: string;
  queuedInputs?: number;
  archivedTotal?: number;
  transcript?: AgentBotActivityTranscript;
}

export const MAX_AGENT_BOT_ACTIVITY_QUERY_ROOTS = 64;

export interface AgentBotActivityQuery {
  sessionId: string;
  botId?: string;
  rootId?: string;
  rootIds?: readonly string[];
  executionSessionId?: string;
  olderThan?: { updatedAt: number; rootId: string };
  archived?: boolean;
  transcript?: { before?: AgentBotActivityMessageCursor };
}

export type AgentBotActivityArchiveRequest = { sessionId: string; rootId: string } & (
  { action: 'archive' | 'closeout'; updatedAt: number } | { action: 'restore' }
);
export type AgentBotActivityArchiveResult = 'ok' | 'busy' | 'changed' | 'pending';
export type AgentBotCloseoutReason =
  | 'delivery'
  | 'busy'
  | 'automation'
  | 'pending_decision'
  | 'viewed'
  | 'draft'
  | 'remote_viewed'
  | 'window_unready'
  | 'unarchived'
  | 'recycle'
  | 'protected'
  | 'unverified'
  | 'runtime'
  | 'files'
  | 'unmerged'
  | 'team'
  | 'shared'
  | 'remote'
  | 'other_goal'
  | 'follow_up';
export interface AgentBotCloseoutItem {
  sessionId: string;
  title: string;
  resource?: 'temporary' | 'runtime';
  state: 'archived' | 'recycled' | 'retained' | 'pending' | 'absent';
  reason?: AgentBotCloseoutReason;
}
export interface AgentBotActivityCloseout {
  id: string;
  updatedAt: number;
  inputRevision: string;
  mode?: 'fast' | 'agent';
  cleanupFingerprint?: string;
  stagedInputId?: string;
  resultId?: string;
  resultSourceId?: string;
  archiveAfterCloseout?: true;
  idleReview?: true;
  goalStatus?: 'completed' | 'incomplete';
  stagedPermissionMode?: string | null;
  preserveDirtyWorktrees?: true;
  summary?: string;
  retainedNote?: string;
  phase: 'working' | 'pending' | 'ready' | 'completed';
  items: AgentBotCloseoutItem[];
  failure?: 'inspection' | 'publication' | 'archiving' | 'changed' | 'busy' | 'runtime';
}
