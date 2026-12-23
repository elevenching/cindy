import { expect, it } from 'vitest';
import { isCloseoutContinuationActive, isCloseoutContinuableState } from '../agentBotCloseoutContinuation.js';

const marker = {
  assignmentInputId: 'buddy-activity:continue:activity:1',
  authorization: { closeoutId: 'closeout-1', laneSessionId: 'lane', permissionMode: 'ask', sourceClientId: 'finish' },
};

it('treats a closeout continuation marker as active only while its result can still resume closeout', () => {
  const base = { duplex: { direct: true, activeAssignmentIds: [marker.assignmentInputId] }, closeoutContinuation: marker };
  expect(isCloseoutContinuationActive({ ...base, phase: 'retrying' })).toBe(true);
  expect(isCloseoutContinuationActive({ ...base, phase: 'working', continuation: { inputId: marker.assignmentInputId } })).toBe(true);
  expect(isCloseoutContinuationActive({ ...base, phase: 'reviewing', reportHash: 'h', conclusion: 'done', checkpoint: { sessionId: 'lane' } })).toBe(true);
  expect(isCloseoutContinuationActive({ ...base, phase: 'reviewing', reportHash: 'h', conclusion: 'done', checkpoint: { sessionId: 'lane', settled: true } })).toBe(false);
  expect(isCloseoutContinuationActive({ ...base, phase: 'reviewing', reportHash: 'h', conclusion: 'done', checkpoint: { sessionId: 'lane', nativeFailure: true } })).toBe(false);
  expect(isCloseoutContinuationActive({ ...base, phase: 'working', cancellation: { targets: [] } })).toBe(false);
  expect(isCloseoutContinuationActive({ ...base, phase: 'working', manualClosedAt: 1 })).toBe(false);
  expect(isCloseoutContinuationActive({ ...base, phase: 'working', duplex: { direct: true, activeAssignmentIds: ['other'] } })).toBe(false);
});

it('treats failed or report-less terminal continuations as continuable despite stale markers and checkpoints', () => {
  const stale = {
    duplex: { direct: true, activeAssignmentIds: [marker.assignmentInputId] },
    closeoutContinuation: marker,
    checkpoint: { sessionId: 'lane', ready: true },
    assignmentInputId: marker.assignmentInputId,
  };
  expect(isCloseoutContinuationActive({ ...stale, phase: 'failed' })).toBe(false);
  expect(isCloseoutContinuationActive({ ...stale, phase: 'reviewing' })).toBe(false);
  expect(isCloseoutContinuationActive({ ...stale, phase: 'completed' })).toBe(false);
  expect(isCloseoutContinuableState({ ...stale, phase: 'failed' })).toBe(true);
  expect(isCloseoutContinuableState({ ...stale, phase: 'reviewing' })).toBe(true);
  expect(isCloseoutContinuableState({ ...stale, phase: 'completed' })).toBe(true);
  expect(isCloseoutContinuableState({ ...stale, phase: 'working' })).toBe(false);
  expect(isCloseoutContinuableState({ ...stale, phase: 'reviewing', reportHash: 'h', conclusion: 'done' })).toBe(false);
  expect(isCloseoutContinuableState({ ...stale, phase: 'failed', continuation: { inputId: 'queued' } })).toBe(false);
});
