import { expect, it } from 'vitest';
import { manualDecision, outstandingSignoff, type ManualStage } from '../agentBotManualCloseout.js';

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
