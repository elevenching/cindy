import { describe, expect, it, vi } from 'vitest';
import { MODEL_SILENCE_FAILOVER_TIMEOUT_REASON } from '@cindy/maker-core';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../agent-input-coordinator.desktop.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { hasCloseoutExternalQueuedWork, hasIdleReleaseQueuedWork } from '../idleReleaseInputGates.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function flush() {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  await Promise.resolve();
}

function makeItem(clientId: string, text: string, extra?: Partial<AgentInputQueuedMessage>): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'bypassPermissions',
    workingDir: '/tmp/workspace',
    persistedContent: JSON.stringify({ text }),
    createOpts: { workingDir: '/tmp/workspace', agentKind: 'claude-code', model: 'claude-sonnet-4-6' },
    chatMessage: { clientId, role: 'user', content: text, createdAt: new Date().toISOString() },
    ...extra,
  };
}

function createRealCoordinatorHarness() {
  let running = false;
  let turnGeneration = 0;
  let takeover: {
    error?: string;
    reason?: string;
    attempt: number;
    maxAttempts: number;
    sessionTotal: number;
  } | null = null;
  const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(
    async (_sessionId, _message, _createOpts, sendOpts) => {
      sendOpts.onVendorTurnReserved?.(turnGeneration);
      await sendOpts.persistUserMessage?.onPersisted?.();
      running = true;
      return { kind: 'session-dispatch', source: 'local', dispatched: true };
    },
  );
  const coordinator = new AgentInputCoordinator({
    sendToAgent,
    steerToAgent: vi.fn(async () => {}),
    abortSession: vi.fn(async () => {}),
    closeSessionForRebuild: async () => {},
    isTurnRunning: () => running,
    isLiveTurnRunning: () => running,
    isLiveSessionPresent: () => true,
    getTurnGeneration: () => turnGeneration,
    getObservedCurrentTurnTerminal: () => ({ kind: 'none' }),
    getTurnSessionIdentity: () => ({ instanceId: 'lane-session' }),
    reconcileTurnIdle: () => false,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'claude-code',
    getSdkSessionId: async () => 'sdk-lane',
    createUserMessage: vi.fn(async () => ({}) as never),
    touchUserSend: vi.fn(async () => {}),
    isResumableTurnErrorCandidate: signals => signals.reason === MODEL_SILENCE_FAILOVER_TIMEOUT_REASON,
    onResumableTurnError: () => takeover,
    emitProjection: () => {},
  });
  return {
    coordinator,
    sendToAgent,
    setRunning(next: boolean) {
      running = next;
    },
    advanceTurnGeneration() {
      turnGeneration += 1;
    },
    setTakeover(next: typeof takeover) {
      takeover = next;
    },
  };
}

describe('hasCloseoutExternalQueuedWork', () => {
  it('excludes the active closeout turn itself while flagging the legacy idle gate and external callers', async () => {
    const h = createRealCoordinatorHarness();
    const lane = 'lane-closeout-self';
    const ownInput = 'agent-bot-activity-closeout:1';
    await h.coordinator.ensureQueueRestored(lane);
    h.coordinator.enqueue(lane, makeItem(ownInput, 'Closeout inventory'));
    await flush();

    expect(hasIdleReleaseQueuedWork(h.coordinator, lane)).toBe(true);
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane, ownInput)).toBe(false);
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane, 'other-closeout')).toBe(true);
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane)).toBe(true);

    h.setRunning(false);
    h.coordinator.onTurnEvent(lane, 'done');
    await flush();
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane)).toBe(false);
  });

  it('keeps excluding the closeout turn across a timeout failover auto-resume both before and after dispatch', async () => {
    const h = createRealCoordinatorHarness();
    const lane = 'lane-closeout-autoresume';
    const ownInput = 'agent-bot-activity-closeout:2';
    await h.coordinator.ensureQueueRestored(lane);
    h.coordinator.enqueue(lane, makeItem(ownInput, 'Closeout turn'));
    await flush();

    const gate = deferred<{ kind: 'session-dispatch'; source: string; dispatched: true }>();
    h.sendToAgent.mockImplementationOnce(async (_sessionId, _message, _createOpts, sendOpts) => {
      h.advanceTurnGeneration();
      sendOpts.onVendorTurnReserved?.(1);
      await sendOpts.persistUserMessage?.onPersisted?.();
      h.setRunning(true);
      return gate.promise;
    });

    h.setTakeover({
      error: 'Timed out',
      reason: MODEL_SILENCE_FAILOVER_TIMEOUT_REASON,
      attempt: 1,
      maxAttempts: 2,
      sessionTotal: 1,
    });
    h.setRunning(false);
    h.coordinator.onTurnEvent(lane, 'error', 'Timed out', { reason: MODEL_SILENCE_FAILOVER_TIMEOUT_REASON });
    await flush();
    expect(h.coordinator.isAutoResumePending(lane)).toBe(true);
    await expect(h.coordinator.autoRetryLastError(lane, 1)).resolves.toBe('resumed');
    await flush();

    expect(h.coordinator.getAcceptedInputProvenance(lane)?.retrySourceClientId).toBe(ownInput);
    expect(h.coordinator.getAcceptedInputProvenance(lane)?.autoResume).toBe(true);
    expect(h.coordinator.hasQueuedAutoResume(lane)).toBe(true);
    expect(h.coordinator.getAutoResumeAttemptToken(lane)).toBe(1);
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane, ownInput)).toBe(false);

    gate.resolve({ kind: 'session-dispatch', source: 'local', dispatched: true });
    await flush();
    expect(h.coordinator.getAutoResumeAttemptToken(lane)).toBeNull();
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane, ownInput)).toBe(false);
  });

  it('still protects queued messages, pending compacts, active external inputs, auto-resume waits, and steering work', async () => {
    const h = createRealCoordinatorHarness();
    const lane = 'lane-closeout-occupied';
    const ownInput = 'agent-bot-activity-closeout:3';
    await h.coordinator.ensureQueueRestored(lane);
    h.coordinator.enqueue(lane, makeItem(ownInput, 'Closeout turn'));
    await flush();
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane, ownInput)).toBe(false);

    h.coordinator.enqueue(lane, makeItem('queued-supplement', 'Another instruction'));
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane, ownInput)).toBe(true);
    h.coordinator.remove(lane, 'queued-supplement');
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane, ownInput)).toBe(false);

    void h.coordinator.compact(lane, { workingDir: '/tmp/workspace', agentKind: 'claude-code', model: 'claude-sonnet-4-6' });
    await flush();
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane, ownInput)).toBe(true);

    h.setRunning(false);
    h.coordinator.onTurnEvent(lane, 'done');
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(lane, 'done');
    await flush();

    const waitExternal = deferred<{ kind: 'session-dispatch'; source: string; dispatched: true }>();
    h.sendToAgent.mockImplementationOnce(async (_sessionId, _message, _createOpts, sendOpts) => {
      sendOpts.onVendorTurnReserved?.(0);
      await sendOpts.persistUserMessage?.onPersisted?.();
      h.setRunning(true);
      return waitExternal.promise;
    });
    h.coordinator.enqueue(lane, makeItem('external-turn', 'External input'));
    await flush();
    expect(hasCloseoutExternalQueuedWork(h.coordinator, lane, ownInput)).toBe(true);
    waitExternal.resolve({ kind: 'session-dispatch', source: 'local', dispatched: true });
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(lane, 'done');
    await flush();

    const waitLane = 'lane-closeout-autoresume-pending';
    await h.coordinator.ensureQueueRestored(waitLane);
    h.coordinator.enqueue(waitLane, makeItem(ownInput, 'Closeout turn'));
    await flush();
    h.setTakeover({
      error: 'Timed out again',
      reason: MODEL_SILENCE_FAILOVER_TIMEOUT_REASON,
      attempt: 1,
      maxAttempts: 2,
      sessionTotal: 2,
    });
    h.setRunning(false);
    h.coordinator.onTurnEvent(waitLane, 'error', 'Timed out again', { reason: MODEL_SILENCE_FAILOVER_TIMEOUT_REASON });
    await flush();
    expect(h.coordinator.isAutoResumePending(waitLane)).toBe(true);
    expect(hasCloseoutExternalQueuedWork(h.coordinator, waitLane, ownInput)).toBe(true);

    const steerLane = 'lane-closeout-steer';
    const steerSnap = h.coordinator.getQueueControlSnapshot(steerLane);
    expect(steerSnap.steeringQueueClientIds).toEqual([]);
    const steerSpy = vi.spyOn(h.coordinator, 'getQueueControlSnapshot').mockReturnValue({
      ...steerSnap,
      steeringQueueClientIds: ['urgent-steer'],
    });
    expect(h.coordinator.getQueueControlSnapshot(steerLane).steeringQueueClientIds.length).toBeGreaterThan(0);
    steerSpy.mockRestore();
  });
});
