import {
  summarizePeerBatchResults,
  type PeerActivityOperationResult,
  type PeerBatchSummary,
} from './agentBotPeerActivitiesCore.js';

export interface PeerCoordinationTask {
  targetRootId: string;
  title?: string;
  mode: 'consult' | 'closeout';
  instruction?: string;
}

export interface PeerCoordinationBatch {
  batchId: string;
  botId: string;
  parentSessionId: string;
  coordinatorRootId: string;
  sourceInputId: string;
  operation: 'closeout' | 'consult';
  userRequestText: string;
  targetOrder: readonly string[];
  results: Map<string, PeerActivityOperationResult>;
  pendingQueue: PeerCoordinationTask[];
  runningTargets: Set<string>;
  awaitingExecution: Set<string>;
  controller: AbortController;
  settled: boolean;
  cancelled: boolean;
}

export type PeerCoordinationStartInput = {
  batchId: string;
  botId: string;
  parentSessionId: string;
  coordinatorRootId: string;
  sourceInputId: string;
  operation: 'closeout' | 'consult';
  userRequestText: string;
  targetOrder: readonly string[];
  initialResults: readonly PeerActivityOperationResult[];
  pendingTasks: readonly PeerCoordinationTask[];
};

export type PeerCoordinationStartResult =
  | {
    status: 'completed';
    batchId: string;
    results: PeerActivityOperationResult[];
    summary: PeerBatchSummary;
  }
  | {
    status: 'pending_coordination';
    batchId: string;
    results: PeerActivityOperationResult[];
    summary: PeerBatchSummary;
  };

export function orderedPeerBatchResults(batch: Pick<PeerCoordinationBatch, 'targetOrder' | 'results'>): PeerActivityOperationResult[] {
  const ordered: PeerActivityOperationResult[] = [];
  for (const rootId of batch.targetOrder) {
    const entry = batch.results.get(rootId);
    if (entry) ordered.push(entry);
  }
  return ordered;
}

export function createAgentBotPeerCoordinator(ports: {
  maxConcurrent?: number;
  runPeerTask(
    batch: PeerCoordinationBatch,
    task: PeerCoordinationTask,
    signal: AbortSignal,
  ): Promise<PeerActivityOperationResult & { awaitingExecution?: true }>;
  onBatchSettled(batch: PeerCoordinationBatch): Promise<void>;
  warn?(error: unknown): void;
}) {
  const maxConcurrent = Math.max(1, ports.maxConcurrent ?? 2);
  const batchesById = new Map<string, PeerCoordinationBatch>();

  function hasPendingForInput(parentSessionId: string, coordinatorRootId: string, sourceInputId: string): boolean {
    for (const batch of batchesById.values()) {
      if (!batch.cancelled
        && batch.parentSessionId === parentSessionId
        && batch.coordinatorRootId === coordinatorRootId
        && batch.sourceInputId === sourceInputId) {
        return true;
      }
    }
    return false;
  }

  function hasPendingForRoot(parentSessionId: string, coordinatorRootId: string): boolean {
    for (const batch of batchesById.values()) {
      if (!batch.cancelled
        && batch.parentSessionId === parentSessionId
        && batch.coordinatorRootId === coordinatorRootId) {
        return true;
      }
    }
    return false;
  }

  function maybeComplete(batch: PeerCoordinationBatch) {
    if (batch.settled
      || batch.cancelled
      || batch.pendingQueue.length > 0
      || batch.runningTargets.size > 0
      || batch.awaitingExecution.size > 0) {
      return;
    }
    batch.settled = true;
    void Promise.resolve()
      .then(() => ports.onBatchSettled(batch))
      .catch(error => ports.warn?.(error))
      .finally(() => {
        batchesById.delete(batch.batchId);
      });
  }

  function pump(batch: PeerCoordinationBatch) {
    if (batch.cancelled || batch.settled) return;
    while (batch.runningTargets.size < maxConcurrent && batch.pendingQueue.length > 0) {
      const task = batch.pendingQueue.shift()!;
      batch.runningTargets.add(task.targetRootId);
      void Promise.resolve()
        .then(() => ports.runPeerTask(batch, task, batch.controller.signal))
        .then(outcome => {
          batch.runningTargets.delete(task.targetRootId);
          if (batch.cancelled) return;
          if (outcome.awaitingExecution) {
            batch.awaitingExecution.add(task.targetRootId);
          } else {
            batch.results.set(task.targetRootId, outcome);
          }
          pump(batch);
          maybeComplete(batch);
        })
        .catch(error => {
          batch.runningTargets.delete(task.targetRootId);
          if (batch.cancelled) return;
          batch.results.set(task.targetRootId, {
            rootId: task.targetRootId,
            title: task.title,
            outcome: 'failed',
            mode: 'delegated_activity',
            reason: error instanceof Error && error.message ? error.message : 'Coordination failed.',
          });
          pump(batch);
          maybeComplete(batch);
        });
    }
    maybeComplete(batch);
  }

  return {
    hasPendingForInput,
    hasPendingForRoot,
    getBatch(batchId: string): PeerCoordinationBatch | undefined {
      return batchesById.get(batchId);
    },
    startBatch(input: PeerCoordinationStartInput): PeerCoordinationStartResult {
      if (hasPendingForInput(input.parentSessionId, input.coordinatorRootId, input.sourceInputId)) {
        throw new Error('A coordination batch is already active for this input.');
      }
      const results = new Map<string, PeerActivityOperationResult>();
      for (const item of input.initialResults) results.set(item.rootId, item);
      for (const task of input.pendingTasks) {
        results.set(task.targetRootId, {
          rootId: task.targetRootId,
          title: task.title,
          outcome: 'pending_coordination',
          mode: 'delegated_activity',
        });
      }
      if (input.pendingTasks.length === 0) {
        const ordered = orderedPeerBatchResults({ targetOrder: input.targetOrder, results });
        return {
          status: 'completed',
          batchId: input.batchId,
          results: ordered,
          summary: summarizePeerBatchResults(ordered),
        };
      }
      const batch: PeerCoordinationBatch = {
        batchId: input.batchId,
        botId: input.botId,
        parentSessionId: input.parentSessionId,
        coordinatorRootId: input.coordinatorRootId,
        sourceInputId: input.sourceInputId,
        operation: input.operation,
        userRequestText: input.userRequestText,
        targetOrder: [...input.targetOrder],
        results,
        pendingQueue: [...input.pendingTasks],
        runningTargets: new Set(),
        awaitingExecution: new Set(),
        controller: new AbortController(),
        settled: false,
        cancelled: false,
      };
      batchesById.set(batch.batchId, batch);
      pump(batch);
      const ordered = orderedPeerBatchResults(batch);
      return {
        status: 'pending_coordination',
        batchId: batch.batchId,
        results: ordered,
        summary: summarizePeerBatchResults(ordered),
      };
    },
    settleDelegatedCloseout(batchId: string, targetRootId: string, outcome: PeerActivityOperationResult): boolean {
      const batch = batchesById.get(batchId);
      if (!batch || batch.cancelled) return false;
      const tracked = batch.awaitingExecution.delete(targetRootId) || batch.runningTargets.delete(targetRootId);
      if (!tracked) return false;
      batch.results.set(targetRootId, outcome);
      pump(batch);
      maybeComplete(batch);
      return true;
    },
    cancelForInput(parentSessionId: string, coordinatorRootId: string, sourceInputId: string): void {
      for (const [id, batch] of batchesById) {
        if (batch.parentSessionId === parentSessionId
          && batch.coordinatorRootId === coordinatorRootId
          && batch.sourceInputId === sourceInputId) {
          batch.cancelled = true;
          batch.controller.abort();
          batchesById.delete(id);
        }
      }
    },
    cancelForCoordinator(parentSessionId: string, coordinatorRootId: string): void {
      for (const [id, batch] of batchesById) {
        if (batch.parentSessionId === parentSessionId && batch.coordinatorRootId === coordinatorRootId) {
          batch.cancelled = true;
          batch.controller.abort();
          batchesById.delete(id);
        }
      }
    },
    abortAll(): void {
      for (const [id, batch] of batchesById) {
        batch.cancelled = true;
        batch.controller.abort();
        batchesById.delete(id);
      }
    },
  };
}
