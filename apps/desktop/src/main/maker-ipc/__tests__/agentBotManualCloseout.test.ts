import { expect, it } from 'vitest';
import { manualDecision, outstandingSignoff, waitingForCloseoutTask, type ManualStage } from '../agentBotManualCloseout.js';

const stage: ManualStage = {
  original: [], permission: null, checks: 0, corrections: [], conflicts: [],
  receipts: [{ id: 'a', revision: 3, delivery: 'result', conclusion: 'done', evidence: 'verified' }],
};

it('requires fresh evidence from every original and newly dispatched execution', () => {
  const task = { id: 'a', revision: 3, delivery: 'result' };
  expect(outstandingSignoff([task], stage)).toBeUndefined();
  for (const added of [{ ...task, id: 'new' }, { ...task, revision: 4 }, { ...task, delivery: 'changed' }]) {
    expect(outstandingSignoff([task, added], stage)).toEqual(added);
  }
});

it('limits investigation to the current goal and bounds recursive verification', () => {
  for (const action of ['verify', 'investigate']) {
    const raw = JSON.stringify({ action, taskId: 'a', summary: 'check the delivery' });
    expect(manualDecision(raw, ['a'], stage).action).toBe(action);
    expect(() => manualDecision(raw, ['other'], stage)).toThrow();
    expect(() => manualDecision(raw, ['a'], { ...stage, checks: 3 })).toThrow();
  }
});

it('only shows a matching live closeout continuation as waiting for a task', () => {
  const task = { id: 'a', sessionId: 'child', revision: 10, title: 'Task', phase: 'working' as const, progress: null, workbenchUrl: null };
  const closeout = { id: 'r', inputRevision: '1', updatedAt: 1, items: [], phase: 'pending' as const,
    manualStage: { ...stage, waiting: { id: 'a', revision: 8, kind: 'finish' as const } } };
  const item = { rootId: 'goal', title: 'Goal', sessionId: 'lane', updatedAt: 1, state: 'running' as const,
    projects: [task], closeout, canSupplement: true };
  expect(waitingForCloseoutTask(item, id => id === 'child')).toBe(true);
  expect(waitingForCloseoutTask(item, () => false)).toBe(false);
  for (const change of [{ id: 'b' }, { revision: 8 }, { superseded: true }, { phase: 'waiting' }, { phase: 'failed' }] as const) {
    expect(waitingForCloseoutTask({ ...item, projects: [{ ...task, ...change }] }, () => true)).toBe(false);
  }
  expect(waitingForCloseoutTask({ ...item, inputRevision: '2' }, () => true)).toBe(false);
  expect(waitingForCloseoutTask({ ...item, closeout: { ...closeout, failure: 'busy' } }, () => true)).toBe(false);
});
