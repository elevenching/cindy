import { extractToolResultDiagnostics, parseToolResultCompactionMarker } from '@cindy/maker-shared/tool-result-compaction';
import { isContentToolFailureLike } from '@cindy/maker-shared/message-presentation';

export const BUDDY_ACTIVITY_ROW_PREFIX = 'activity:';
export const BUDDY_ACTIVITY_CHECKPOINT_PREFIX = 'buddy-activity:checkpoint:';
export const BUDDY_ACTIVITY_DECISION_PREFIX = 'buddy-activity:decision:';

export function isBuddyActivityCheckpoint(inputId: string | null | undefined): boolean {
  return inputId?.startsWith(BUDDY_ACTIVITY_CHECKPOINT_PREFIX) === true;
}

export function isPrivateBuddyActivityProcess(meta: {
  botPrivateReply?: unknown;
  replyToClientId?: unknown;
}): boolean {
  return meta.botPrivateReply === true && typeof meta.replyToClientId === 'string'
    && isBuddyActivityCheckpoint(meta.replyToClientId);
}

export function buddyActivityToolOutcome(output: unknown): 'success' | 'failure' | undefined {
  const result = parseToolResultCompactionMarker(output)?.diagnostics ?? extractToolResultDiagnostics(output);
  if (result?.ok === false || result?.isError === true || result?.outcomeUnknown === true
    || result?.outcome === 'failed' || result?.outcome === 'unknown'
    || result?.effect === 'refused' || result?.effect === 'unverifiable') return 'failure';
  const text = typeof output === 'string' ? output : JSON.stringify(output);
  if (isContentToolFailureLike({ body: '', secondaryBody: text })) return 'failure';
  if (result?.ok === true) return 'success';
}

export type BuddyActivityPhase =
  | 'queued' | 'working' | 'verifying' | 'retrying' | 'waiting' | 'reviewing' | 'failed' | 'completed';

export interface BuddyActivityView {
  id: string;
  title: string;
  phase: BuddyActivityPhase;
  progress: string | null;
  sessionId: string | null;
  workbenchUrl: string | null;
  revision: number;
  archivedWorkers?: { sessionId: string; title: string }[];
}

export type BuddyActivityListResult =
  | { ok: true; activities: BuddyActivityView[] }
  | { ok: false; errorCode: string; message: string };
