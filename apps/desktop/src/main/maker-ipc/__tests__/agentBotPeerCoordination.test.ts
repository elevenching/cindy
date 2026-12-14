import { expect, it, vi } from 'vitest';
import {
  createAgentBotPeerCoordinator,
  orderedPeerBatchResults,
  type PeerCoordinationBatch,
  type PeerCoordinationStartInput,
  type PeerCoordinationTask,
} from '../agentBotPeerCoordinationCore.js';
import type { PeerActivityOperationResult } from '../agentBotPeerActivitiesCore.js';

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

const tick = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };

const task = (targetRootId: string): PeerCoordinationTask => ({ targetRootId, title: targetRootId, mode: 'closeout' });

const startInput = (overrides: Partial<PeerCoordinationStartInput> & {
  pendingTasks?: readonly PeerCoordinationTask[];
}): PeerCoordinationStartInput => ({
  batchId: 'batch-1',
  botId: 'bot',
  parentSessionId: 'parent',
  coordinatorRootId: 'coordinator',
  sourceInputId: 'input-1',
  operation: 'closeout',
  userRequestText: '把这些活动收尾归档',
  targetOrder: ['a', 'b', 'c'],
  initialResults: [{ rootId: 'c', outcome: 'already_archived', verifiedArchived: true }],
  pendingTasks: [],
  ...overrides,
});

it('completes immediately when every target was already resolved', () => {
  const runPeerTask = vi.fn();
  const onBatchSettled = vi.fn();
  const coordinator = createAgentBotPeerCoordinator({ runPeerTask, onBatchSettled });
  const outcome = coordinator.startBatch(startInput({}));
  expect(outcome).toMatchObject({ status: 'completed', batchId: 'batch-1' });
  expect(outcome.results.map(result => result.rootId)).toEqual(['c']);
  expect(runPeerTask).not.toHaveBeenCalled();
  expect(onBatchSettled).not.toHaveBeenCalled();
});

it('keeps the batch pending, limits concurrency and settles once in target order', async () => {
  const gates = new Map<string, ReturnType<typeof deferred<PeerActivityOperationResult>>>();
  let running = 0;
  let peak = 0;
  const settled = deferred<PeerCoordinationBatch>();
  const coordinator = createAgentBotPeerCoordinator({
    maxConcurrent: 2,
    runPeerTask(_batch, pending) {
      running++;
      peak = Math.max(peak, running);
      const gate = deferred<PeerActivityOperationResult>();
      gates.set(pending.targetRootId, gate);
      return gate.promise.finally(() => { running--; });
    },
    onBatchSettled: async batch => { settled.resolve(batch); },
  });
  const outcome = coordinator.startBatch(startInput({
    targetOrder: ['a', 'b', 'c', 'd'],
    initialResults: [],
    pendingTasks: [task('a'), task('b'), task('c'), task('d')],
  }));
  expect(outcome.status).toBe('pending_coordination');
  expect(outcome.summary).toMatchObject({ total: 4, pending: 4 });
  await tick();
  expect(peak).toBe(2);

  gates.get('b')!.resolve({ rootId: 'b', outcome: 'closed', verifiedArchived: true });
  gates.get('a')!.resolve({ rootId: 'a', outcome: 'blocked', reason: 'busy' });
  await tick();
  expect(gates.has('c')).toBe(true);
  expect(peak).toBe(2);

  gates.get('d')!.resolve({ rootId: 'd', outcome: 'failed', reason: 'verification_failed' });
  gates.get('c')!.resolve({ rootId: 'c', outcome: 'already_archived' });
  const batch = await settled.promise;
  expect(running).toBe(0);
  expect(orderedPeerBatchResults(batch).map(result => [result.rootId, result.outcome])).toEqual([
    ['a', 'blocked'], ['b', 'closed'], ['c', 'already_archived'], ['d', 'failed'],
  ]);
  await tick();
  expect(coordinator.hasPendingForInput('parent', 'coordinator', 'input-1')).toBe(false);
});

it('resolves a delegated closeout that waits for its execution report', async () => {
  const settled = deferred<PeerCoordinationBatch>();
  const coordinator = createAgentBotPeerCoordinator({
    runPeerTask: async (_batch, pending) => ({ rootId: pending.targetRootId, outcome: 'pending_coordination', awaitingExecution: true }),
    onBatchSettled: async batch => { settled.resolve(batch); },
  });
  const outcome = coordinator.startBatch(startInput({ targetOrder: ['a'], initialResults: [], pendingTasks: [task('a')] }));
  expect(outcome.status).toBe('pending_coordination');
  await tick();
  expect(coordinator.getBatch('batch-1')?.awaitingExecution.has('a')).toBe(true);

  expect(coordinator.settleDelegatedCloseout('batch-1', 'a', { rootId: 'a', outcome: 'closed', verifiedArchived: true })).toBe(true);
  const batch = await settled.promise;
  expect(batch.results.get('a')).toMatchObject({ outcome: 'closed', verifiedArchived: true });
  await tick();
  expect(coordinator.getBatch('batch-1')).toBeUndefined();
});

it('records a rejected coordination task as a failure and still settles', async () => {
  const settled = deferred<PeerCoordinationBatch>();
  const warn = vi.fn();
  const coordinator = createAgentBotPeerCoordinator({
    runPeerTask: async () => { throw new Error('owner changed'); },
    onBatchSettled: async batch => { settled.resolve(batch); },
    warn,
  });
  coordinator.startBatch(startInput({ targetOrder: ['a'], initialResults: [], pendingTasks: [task('a')] }));
  const batch = await settled.promise;
  expect(batch.results.get('a')).toMatchObject({ outcome: 'failed', reason: 'owner changed' });
  expect(warn).not.toHaveBeenCalled();
});

it('rejects a second batch for the same input and cancels an active batch on demand', async () => {
  const gate = deferred<PeerActivityOperationResult>();
  const onBatchSettled = vi.fn();
  const coordinator = createAgentBotPeerCoordinator({
    runPeerTask: () => gate.promise,
    onBatchSettled,
  });
  coordinator.startBatch(startInput({ targetOrder: ['a'], initialResults: [], pendingTasks: [task('a')] }));
  expect(() => coordinator.startBatch(startInput({ batchId: 'batch-2', targetOrder: ['a'], initialResults: [], pendingTasks: [task('a')] })))
    .toThrowError('A coordination batch is already active for this input.');
  expect(coordinator.hasPendingForRoot('parent', 'coordinator')).toBe(true);
  coordinator.cancelForInput('parent', 'coordinator', 'input-1');
  expect(coordinator.hasPendingForInput('parent', 'coordinator', 'input-1')).toBe(false);
  gate.resolve({ rootId: 'a', outcome: 'closed' });
  await tick();
  expect(onBatchSettled).not.toHaveBeenCalled();
  expect(coordinator.settleDelegatedCloseout('batch-1', 'a', { rootId: 'a', outcome: 'closed' })).toBe(false);
});

it('aborts every live batch when the account changes', async () => {
  const coordinator = createAgentBotPeerCoordinator({
    runPeerTask: (_batch, pending, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
    onBatchSettled: vi.fn(),
  });
  coordinator.startBatch(startInput({ targetOrder: ['a'], initialResults: [], pendingTasks: [task('a')] }));
  coordinator.abortAll();
  expect(coordinator.hasPendingForInput('parent', 'coordinator', 'input-1')).toBe(false);
});
