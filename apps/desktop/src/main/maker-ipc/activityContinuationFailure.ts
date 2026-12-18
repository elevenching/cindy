import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';

export const ACTIVITY_CONTINUATION_INVALIDATED_REASON = 'ACTIVITY_CONTINUATION_INVALIDATED';

export function createActivityContinuationInvalidatedError(
  message = 'The activity continuation owner request changed.',
): Error & { code: 'PRECONDITION_FAILED'; reason: typeof ACTIVITY_CONTINUATION_INVALIDATED_REASON } {
  return Object.assign(createIpcError('PRECONDITION_FAILED', message), {
    reason: ACTIVITY_CONTINUATION_INVALIDATED_REASON,
  }) as Error & { code: 'PRECONDITION_FAILED'; reason: typeof ACTIVITY_CONTINUATION_INVALIDATED_REASON };
}

export function isActivityContinuationInvalidatedError(error: unknown): boolean {
  return isIpcError(error) && error.code === 'PRECONDITION_FAILED'
    && (error as { reason?: unknown }).reason === ACTIVITY_CONTINUATION_INVALIDATED_REASON;
}
