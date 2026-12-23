export interface CloseoutContinuationState {
  closeoutContinuation?: {
    assignmentInputId?: string;
    authorization?: { laneSessionId?: string; sourceClientId?: string };
  };
  duplex?: { direct?: boolean; activeAssignmentIds?: string[] };
  assignmentInputId?: string;
  continuation?: unknown;
  phase?: string;
  manualClosedAt?: number;
  cancellation?: unknown;
  reportHash?: string;
  conclusion?: string;
  checkpoint?: { sessionId?: string; ready?: boolean; settled?: boolean; nativeFailure?: boolean; };
}

function continuationInputId(state: CloseoutContinuationState): string | undefined {
  const continuation = state.continuation as { inputId?: unknown } | null | undefined;
  return typeof continuation?.inputId === 'string' ? continuation.inputId : undefined;
}

export function isCloseoutContinuationActive(state: CloseoutContinuationState | null | undefined): boolean {
  if (!state?.duplex || !state.closeoutContinuation) return false;
  if (state.manualClosedAt != null || state.cancellation) return false;
  const marker = state.closeoutContinuation.assignmentInputId;
  if (!marker) return false;
  const assignment = state.duplex.activeAssignmentIds?.at(-1) ?? state.assignmentInputId;
  if (marker !== assignment && marker !== continuationInputId(state)) return false;
  if (state.phase === 'working' || state.phase === 'verifying' || state.phase === 'retrying') return true;
  return state.phase === 'reviewing'
    && Boolean(state.reportHash && state.conclusion && state.checkpoint
      && !state.checkpoint.settled && !state.checkpoint.nativeFailure);
}

export function isCloseoutContinuableState(state: CloseoutContinuationState | null | undefined): boolean {
  if (!state?.duplex || state.manualClosedAt != null || state.cancellation || state.continuation) return false;
  if (isCloseoutContinuationActive(state)) return false;
  if (state.phase === 'completed' || state.phase === 'failed') return true;
  return state.phase === 'reviewing' && !state.reportHash;
}
