import { authorizeAgentBotActions } from '../agentBotDecision.js';
import { expect, it, vi } from 'vitest';
import { canRetryWindowBlockedCloseout, closeoutInventoryBlockers, closeoutProjectsForRoot, createAgentBotCloseoutRuntime, readCloseoutResumeReceipt, recoverStagedActivityCloseout, type CloseoutExecution } from '../agentBotCloseoutRuntime.js';
import { patchAgentBotTarget } from '../agentBotLedger.js';
import type { Session } from '@cindy/maker-core';
import { closeoutRuntimeDisposition, deliverAndReleaseIdleRuntimes, shouldPublishCloseoutResult, formatDeliveredCloseoutNotice, mergeAgentBotCloseoutText, releaseAgentBotActivityRuntime, releaseCloseoutRuntimeWhenIdle } from '../agentBotActivityCloseout.js';

it('recognizes prior release of both the decision session and project task without touching a restored runtime', () => {
  for (const lane of [true, false]) {
    const row = { source: lane ? 'bot' : 'desktop', status: 'archived' };
    expect(closeoutRuntimeDisposition(row, lane, false)).toBe('absent');
    expect(closeoutRuntimeDisposition(row, lane, true)).toBe('protected');
    expect(closeoutRuntimeDisposition(row, !lane, false)).toBe('protected');
    expect(closeoutRuntimeDisposition({ ...row, status: 'active' }, lane, true)).toBe('release');
    expect(closeoutRuntimeDisposition({ ...row, status: 'active' }, lane, false)).toBe('absent');
    expect(closeoutRuntimeDisposition({ ...row, status: 'unknown' }, lane, false)).toBe('protected');
  }
});

it('keeps closeout projects scoped to the requested activity root', () => {
  const projects = [{ rootId: 'current', sessionId: 'own' }, { rootId: 'other', sessionId: 'foreign' }];
  expect(closeoutProjectsForRoot(projects, 'current')).toEqual([projects[0]]);
});

it('keeps a verified result once and preserves a distinct closeout blocker', () => {
  const delivery = '17 × 9 = 153.';
  const blocker = 'The workspace owner needs to confirm retention of a modified file.';
  expect(mergeAgentBotCloseoutText(delivery, delivery)).toBe(delivery);
  expect(mergeAgentBotCloseoutText(delivery, blocker)).toBe(delivery + '\n\n' + blocker);
  expect(mergeAgentBotCloseoutText(delivery, delivery + '\n\n' + blocker)).toBe(delivery + '\n\n' + blocker);
});

it('does not repeat the prior delivery text on delivered closeout failure notices', () => {
  const delivery = '已核对完成：两条回复的根因如下。';
  expect(formatDeliveredCloseoutNotice(delivery, '未能完成目标收尾', false)).toBe('未能完成目标收尾');
  expect(formatDeliveredCloseoutNotice(delivery, '已归档。', true)).toBe(delivery + '\n\n已归档。');
});

it('recovers an unstaged window blocker only for the same input and activity revision', () => {
  const blocker = { sessionId: 'execution', title: 'Execution', state: 'pending' as const, reason: 'window_unready' as const };
  const receipt = { id: 'original', updatedAt: 12, inputRevision: '2:1', mode: 'agent' as const,
    phase: 'pending' as const, resultSourceId: 'request', items: [blocker] };
  expect(canRetryWindowBlockedCloseout(receipt, 'request', '2:1')).toBe(true);
  expect(canRetryWindowBlockedCloseout(receipt, 'new-request', '2:1')).toBe(false);
  expect(canRetryWindowBlockedCloseout(receipt, 'request', '3:2')).toBe(false);
  expect(canRetryWindowBlockedCloseout({ ...receipt, stagedInputId: 'attempt' }, 'request', '2:1')).toBe(false);
  expect(canRetryWindowBlockedCloseout({ ...receipt, items: [blocker, { ...blocker, reason: 'draft' }] }, 'request', '2:1'))
    .toBe(false);
});

it('clears the completed closeout obligation once and leaves sibling targets intact', () => {
  const target = { rootId: 'activity', state: 'completed' as const, afterDeliveryPending: true as const };
  const sibling = { ...target, rootId: 'other' };
  const meta = { rootId: target.rootId, state: target.state, targets: [target, sibling] };
  const settled = patchAgentBotTarget(meta, target.rootId, { afterDeliveryPending: undefined });
  expect(settled?.targets).toEqual([{ ...target, afterDeliveryPending: undefined }, sibling]);
  expect(patchAgentBotTarget(settled!, target.rootId, { afterDeliveryPending: undefined })).toBeUndefined();
});

it('restores only the current agent closeout receipt with the same lane and permission mode', () => {
  const receipt = { id: 'original', updatedAt: 12, inputRevision: '2:2', mode: 'agent' as const,
    phase: 'pending' as const, items: [], preserveDirtyWorktrees: true as const };
  const activity = { sessionId: 'lane', closeout: receipt };
  const authorization = { closeoutId: receipt.id, laneSessionId: 'lane', permissionMode: 'ask' };
  expect(readCloseoutResumeReceipt(activity, authorization, 'ask')).toBe(receipt);
  expect(readCloseoutResumeReceipt({ sessionId: 'lane' }, authorization, 'ask')).toBeUndefined();
  expect(readCloseoutResumeReceipt({ ...activity, closeout: { ...receipt, id: 'new-closeout' } }, authorization, 'ask')).toBeUndefined();
  expect(readCloseoutResumeReceipt({ ...activity, closeout: { ...receipt, phase: 'completed' } }, authorization, 'ask')).toBeUndefined();
  expect(readCloseoutResumeReceipt({ ...activity, sessionId: 'another-lane' }, authorization, 'ask')).toBeUndefined();
  expect(readCloseoutResumeReceipt(activity, authorization, 'bypassPermissions')).toBeUndefined();
});

it('cleans registered temporary resources without archiving, then rechecks closeout blockers', async () => {
  const execution = (id: string, kind: 'query' | 'project', worktree: CloseoutExecution['worktree']): CloseoutExecution => ({
    sessionId: id, title: id, activities: [{ id, kind, phase: 'completed', revision: 2, deliveryVisible: true }],
    status: 'active', busy: false, protected: false, worktree,
    result: { sessionId: id, title: id, state: 'pending', reason: 'recycle' },
  });
  const query = execution('query', 'query', { status: 'none' });
  const project = execution('project', 'project', { status: 'clean_merged', branch: 'activity', sourceBranch: 'dev' });
  const temp = { sessionId: 'lane', hasRegistered: true, registeredCount: 1, hasUnregisteredEntries: false, activeIds: ['registered'] };
  const recycle = vi.fn(async () => {
    temp.hasRegistered = false;
    return [{ sessionId: 'lane', title: 'Temporary', resource: 'temporary' as const, state: 'recycled' as const }];
  });
  const persist = vi.fn(async () => undefined);
  const runtime = createAgentBotCloseoutRuntime({
    request: { inputId: 'turn', permissionMode: 'auto' },
    receipt: { id: 'closeout', updatedAt: 12, inputRevision: '2:2', phase: 'working', items: [] },
    list: async () => ({ executions: [query, project], temporary: [temp] }), recycle, persist,
  });
  const assertCurrent = () => undefined;
  expect(await runtime.invoke({ action: 'inspect_closeout' }, assertCurrent)).toMatchObject({ ok: true, closeout: { executions: [query, project] } });
  expect(await runtime.invoke({ action: 'archive_execution' }, assertCurrent))
    .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  expect(await runtime.invoke({ action: 'commit_closeout' }, assertCurrent)).toMatchObject({ ok: false, errorCode: 'CLOSEOUT_BLOCKED' });
  query.result = { sessionId: 'query', title: query.title, state: 'retained' };
  project.result = { sessionId: 'project', title: project.title, state: 'recycled' };
  expect(await runtime.invoke({ action: 'recycle_temporary', session_id: 'lane' }, assertCurrent)).toMatchObject({ ok: true });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Finished' }, assertCurrent)).toEqual({ ok: true, staged: true });
  expect(runtime.receipt()).toMatchObject({ phase: 'ready', summary: 'Finished' });
  expect([query.status, project.status]).toEqual(['active', 'active']);
  expect(await runtime.canFinalize()).toBe(true);
  project.busy = true;
  expect(await runtime.canFinalize()).toBe(false);
});

it('preserves explicit viewed, remote_viewed, and unarchived closeout blocker reasons', async () => {
  const viewedExecution: CloseoutExecution = {
    sessionId: 'exec-viewed', title: 'Viewed execution',
    activities: [{ id: 'exec-viewed', kind: 'project', phase: 'completed', revision: 2, deliveryVisible: true }],
    status: 'active', busy: false, protected: false, worktree: { status: 'none' },
    result: { sessionId: 'exec-viewed', title: 'Viewed execution', state: 'pending', reason: 'viewed' },
  };
  const runtime = createAgentBotCloseoutRuntime({
    request: { inputId: 'turn', permissionMode: 'auto' },
    receipt: { id: 'closeout-2', updatedAt: 13, inputRevision: '3:1', phase: 'working', items: [] },
    list: async () => ({
      executions: [viewedExecution],
      temporary: [{ sessionId: 'exec-viewed', hasRegistered: true, registeredCount: 1, hasUnregisteredEntries: false, activeIds: ['a'] }],
    }),
    recycle: async () => [{ sessionId: 'exec-viewed', title: 'Viewed execution · Temp', resource: 'temporary', state: 'pending', reason: 'unarchived' }],
    persist: async () => undefined,
  });
  const assertCurrent = () => undefined;
  expect(await runtime.invoke({ action: 'recycle_temporary', session_id: 'exec-viewed' }, assertCurrent)).toEqual({
    ok: true,
    closeout: [{ sessionId: 'exec-viewed', title: 'Viewed execution · Temp', resource: 'temporary', state: 'pending', reason: 'unarchived' }],
  });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Blocked' }, assertCurrent)).toEqual({
    ok: false,
    errorCode: 'CLOSEOUT_BLOCKED',
    blockers: [
      { sessionId: 'exec-viewed', reason: 'viewed' },
      { sessionId: 'exec-viewed', reason: 'unarchived' },
      { sessionId: 'exec-viewed', reason: 'recycle' },
    ],
  });
});

it('reports busy when a retained execution becomes busy before finalization', async () => {
  const retainedExecution: CloseoutExecution = {
    sessionId: 'exec-retained', title: 'Retained execution',
    activities: [{ id: 'exec-retained', kind: 'project', phase: 'completed', revision: 2, deliveryVisible: true }],
    status: 'archived', busy: true, protected: false, worktree: { status: 'dirty_files', branch: 'activity', sourceBranch: 'dev' },
    result: { sessionId: 'exec-retained', title: 'Retained execution', state: 'retained', reason: 'files' },
  };
  const runtime = createAgentBotCloseoutRuntime({
    request: { inputId: 'turn', permissionMode: 'auto' },
    receipt: { id: 'closeout-3', updatedAt: 14, inputRevision: '4:1', phase: 'working', items: [] },
    list: async () => ({ executions: [retainedExecution], temporary: [] }),
    recycle: async () => [],
    persist: async () => undefined,
  });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Blocked by busy' }, () => undefined)).toEqual({
    ok: false,
    errorCode: 'CLOSEOUT_BLOCKED',
    blockers: [{ sessionId: 'exec-retained', reason: 'busy' }],
  });
});

it('only reports release after Maker removes the exact runtime and supports retrying a failed close', async () => {
  const live = { id: 'lane', getStatus: () => 'error' } as Session;
  const maker = {
    getSession: vi.fn<() => Session | undefined>().mockReturnValue(live),
    closeSessionIfCurrent: vi.fn<() => Promise<'closed' | undefined>>().mockResolvedValue('closed'),
  };
  const suppress = async <T>(_id: string, run: () => Promise<T>) => run();
  expect(await releaseAgentBotActivityRuntime(maker, live, suppress, false)).toBe('runtime');
  const teardown = { reason: 'navigation', requireRuntimeExit: true };
  expect(maker.closeSessionIfCurrent).toHaveBeenLastCalledWith(live, 'runtime-refresh', { onlyIfIdle: true, teardown });
  maker.getSession.mockReturnValue(undefined);
  expect(await releaseAgentBotActivityRuntime(maker, live, suppress, true)).toBeUndefined();
  expect(maker.closeSessionIfCurrent).toHaveBeenLastCalledWith(live, 'runtime-refresh', { onlyIfIdle: false, teardown });
});

it('allows a closeout group when an already archived target is included', () => {
  const input = { text: '把前面两个活动收尾', candidates: [{ id: 'a' }, { id: 'b' }],
    requested: [{ id: 'a', action: 'closeout' as const, groupScope: 'all' as const }] };
  expect(authorizeAgentBotActions(input)).toEqual([]);
  const requested = [...input.requested, { ...input.requested[0]!, id: 'b' }];
  expect(authorizeAgentBotActions({ ...input, requested })).toMatchObject([{ id: 'a' }, { id: 'b' }]);
  expect(authorizeAgentBotActions({ ...input, requested, candidates: [{ id: 'a' }, { id: 'b', archived: true }] }))
    .toMatchObject([{ id: 'a' }, { id: 'b', alreadyArchived: true }]);
});

it('keeps a conditional inspection read-only and stages an Agent decision even without related executions', async () => {
  const persist = vi.fn(async () => undefined);
  const runtime = createAgentBotCloseoutRuntime({
    receipt: { id: 'closeout', mode: 'agent', phase: 'working', updatedAt: 1, inputRevision: '1:1', items: [] },
    request: { inputId: 'chat-turn', permissionMode: 'auto' },
    readOnlyInspection: true,
    list: async () => ({ executions: [], temporary: [] }),
    recycle: vi.fn(),
    persist,
  });
  const assertCaller = () => undefined;
  expect((await runtime.invoke({ action: 'inspect_closeout' }, assertCaller)).ok).toBe(true);
  expect(persist).not.toHaveBeenCalled();
  expect(await runtime.canFinalize()).toBe(false);
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Checked the answer' }, assertCaller))
    .toEqual({ ok: true, staged: true });
  expect(persist).toHaveBeenCalledWith(expect.objectContaining({
    phase: 'ready', stagedInputId: 'chat-turn', stagedPermissionMode: 'auto',
  }));
  expect(await runtime.canFinalize()).toBe(true);
});

it('yields to the accepted execution and allows another execution on a fresh checkpoint', async () => {
  const options = {
    receipt: { id: 'closeout', mode: 'agent' as const, phase: 'working' as const, updatedAt: 1, inputRevision: '1:1', items: [] },
    request: { inputId: 'turn', permissionMode: 'auto' },
    list: vi.fn(async () => ({ executions: [], temporary: [] })),
    recycle: vi.fn(),
    persist: vi.fn(),
  };
  const runtime = createAgentBotCloseoutRuntime(options);
  const dispatch = vi.fn(async (markDispatched: () => void) => {
    markDispatched();
    return { ok: true };
  });
  expect(await runtime.continueExecution(dispatch)).toEqual({ ok: true });
  expect(await runtime.continueExecution(dispatch)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  expect(await runtime.invoke({ action: 'inspect_closeout' }, () => undefined))
    .toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  expect(options.list).not.toHaveBeenCalled();

  const checkpoint = createAgentBotCloseoutRuntime({ ...options, request: { inputId: 'checkpoint', permissionMode: 'auto' } });
  expect(await checkpoint.continueExecution(dispatch)).toEqual({ ok: true });
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it('recovers only the matching staged input and permission and rechecks saved cleanup evidence', () => {
  const staged = { id: 'closeout', phase: 'ready' as const, mode: 'agent' as const, updatedAt: 1,
    inputRevision: '1:1', items: [], stagedInputId: 'turn', stagedPermissionMode: 'auto' };
  expect(recoverStagedActivityCloseout(staged, 'turn', 'auto', 'current')).toBeUndefined();
  const verified = { ...staged, cleanupFingerprint: 'current' };
  expect(recoverStagedActivityCloseout(verified, 'turn', 'auto', 'current')).toBe(verified);
  expect(recoverStagedActivityCloseout(verified, 'next-turn', 'auto', 'current')).toBeUndefined();
  expect(recoverStagedActivityCloseout(verified, 'turn', 'ask', 'current')).toBeUndefined();
  const pending = { ...staged, phase: 'pending' as const, cleanupFingerprint: 'prior' };
  expect(recoverStagedActivityCloseout(pending, 'turn', 'auto', 'prior')).toBe(pending);
  expect(recoverStagedActivityCloseout(pending, 'turn', 'auto', 'changed')).toBeUndefined();
});


it('requires and records the idle goal review decision while allowing incomplete review past cleanup blockers', async () => {
  const blocked: CloseoutExecution = {
    sessionId: 'execution', title: 'Execution',
    activities: [{ id: 'execution', kind: 'project', phase: 'completing', revision: 2, deliveryVisible: false }],
    status: 'active', busy: false, protected: false, worktree: { status: 'none' },
    result: { sessionId: 'execution', title: 'Execution', state: 'pending', reason: 'busy' },
  };
  const persist = vi.fn(async () => undefined);
  const runtime = createAgentBotCloseoutRuntime({
    request: { inputId: 'idle-turn', permissionMode: 'auto' },
    receipt: { id: 'idle-closeout', updatedAt: 15, inputRevision: '5:1', phase: 'working', idleReview: true, items: [] },
    requireGoalStatus: true,
    list: async () => ({ executions: [blocked], temporary: [] }),
    recycle: async () => [],
    persist,
  });
  const assertCurrent = () => undefined;
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Checked' }, assertCurrent))
    .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Still working', goal_status: 'completed' }, assertCurrent))
    .toMatchObject({ ok: false, errorCode: 'CLOSEOUT_BLOCKED' });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Goal remains open', goal_status: 'incomplete' }, assertCurrent))
    .toEqual({ ok: true, staged: true });
  expect(runtime.receipt()).toMatchObject({ phase: 'ready', goalStatus: 'incomplete', idleReview: true });
  expect(await runtime.canFinalize()).toBe(true);
});

it('records an idle completed goal decision only after cleanup blockers are cleared', async () => {
  const clean: CloseoutExecution = {
    sessionId: 'execution', title: 'Execution',
    activities: [{ id: 'execution', kind: 'project', phase: 'completed', revision: 2, deliveryVisible: true }],
    status: 'active', busy: false, protected: false, worktree: { status: 'none' },
    result: { sessionId: 'execution', title: 'Execution', state: 'recycled' },
  };
  const persist = vi.fn(async () => undefined);
  const runtime = createAgentBotCloseoutRuntime({
    request: { inputId: 'idle-turn', permissionMode: 'auto' },
    receipt: { id: 'idle-closeout', updatedAt: 15, inputRevision: '5:1', phase: 'working', idleReview: true, items: [] },
    requireGoalStatus: true,
    list: async () => ({ executions: [clean], temporary: [] }),
    recycle: async () => [],
    persist,
  });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Goal verified complete', goal_status: 'completed' }, () => undefined))
    .toEqual({ ok: true, staged: true });
  expect(runtime.receipt()).toMatchObject({ phase: 'ready', goalStatus: 'completed', idleReview: true });
  expect(await runtime.canFinalize()).toBe(true);
});

it('stages activity signoff and lets the host recycle registered temporary resources afterwards', async () => {
  const temporary = [{ sessionId: 'lane', hasRegistered: true, registeredCount: 1, hasUnregisteredEntries: false, activeIds: ['owned'] }];
  const inventory = { executions: [], temporary };
  const recycle = vi.fn();
  const runtime = createAgentBotCloseoutRuntime({
    receipt: { id: 'layered', phase: 'working', updatedAt: 1, inputRevision: '1:1', items: [] },
    request: { inputId: 'owner-request', permissionMode: 'ask' },
    hostWillRecycle: true,
    list: async () => inventory,
    recycle, persist: async () => {},
  });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Verified activity and execution cleanup' }, () => {}))
    .toEqual({ ok: true, staged: true });
  expect(recycle).not.toHaveBeenCalled();
  expect(await runtime.canFinalize()).toBe(true);
  expect(closeoutInventoryBlockers(inventory, runtime.receipt().items)).toEqual([{ sessionId: 'lane', reason: 'recycle' }]);
  temporary[0]!.hasRegistered = false;
  expect(closeoutInventoryBlockers(inventory, runtime.receipt().items)).toEqual([]);
});


it('lets host closeout clean safe intermediates while preserving real blockers', () => {
  const execution = (sessionId: string, reason: CloseoutExecution['result']['reason']): CloseoutExecution => ({
    sessionId, title: sessionId,
    activities: [{ id: sessionId, kind: 'project', phase: 'failed', revision: 2, deliveryVisible: false }],
    status: 'active', busy: false, protected: false, worktree: { status: 'none' },
    result: { sessionId, title: sessionId, state: 'pending', reason },
  });
  const recycle = execution('recyclable', 'recycle');
  const delivery = execution('missing-delivery', 'delivery');
  const files = execution('dirty', 'files');
  const unmerged = execution('unmerged', 'unmerged');
  const busy = { ...execution('busy', 'busy'), busy: true };
  const blockers = closeoutInventoryBlockers({
    executions: [recycle, delivery, files, unmerged, busy],
    temporary: [{ sessionId: 'lane', hasRegistered: true, registeredCount: 1, hasUnregisteredEntries: false, activeIds: ['a'] }],
  }, [{ sessionId: 'stale', resource: 'temporary', title: 'Temporary', state: 'pending', reason: 'recycle' }], true);
  expect(blockers).toEqual([
    { sessionId: 'missing-delivery', reason: 'delivery' },
    { sessionId: 'dirty', reason: 'files' },
    { sessionId: 'unmerged', reason: 'unmerged' },
    { sessionId: 'busy', reason: 'busy' },
  ]);
  expect(closeoutInventoryBlockers({
    executions: [recycle, busy],
    temporary: [{ sessionId: 'lane', hasRegistered: true, registeredCount: 1, hasUnregisteredEntries: false, activeIds: ['a'] }],
  }, [{ sessionId: 'stale', resource: 'temporary', title: 'Temporary', state: 'pending', reason: 'recycle' }])).toEqual([
    { sessionId: 'recyclable', reason: 'recycle' },
    { sessionId: 'busy', reason: 'busy' },
    { sessionId: 'stale', reason: 'recycle' },
    { sessionId: 'lane', reason: 'recycle' },
  ]);
});

it('leaves button failures in the activity panel and automatic retries with the goal loop', () => {
  expect(shouldPublishCloseoutResult(false)).toBe(false);
  expect(shouldPublishCloseoutResult(false, 'source', true)).toBe(false);
  expect(shouldPublishCloseoutResult(false, 'source')).toBe(true);
  expect(shouldPublishCloseoutResult(true, 'source', true)).toBe(true);
  expect(shouldPublishCloseoutResult(true)).toBe(true);
});

it('waits through a delayed runtime exit without spending a new closeout attempt', async () => {
  vi.useFakeTimers();
  try {
    const start = Date.now();
    const release = vi.fn(async () => Date.now() < start + 30_000 ? 'busy' as const : 'absent' as const);
    const pending = releaseCloseoutRuntimeWhenIdle(release, new AbortController().signal, start + 35_000);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(await pending).toBe('absent');
    expect(release.mock.calls.length).toBeLessThan(24);
  } finally {
    vi.useRealTimers();
  }
});

it('bounds the idle wait, preserves protected runtimes and cancels before a new probe', async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const release = vi.fn(async () => 'busy' as const);
    const pending = releaseCloseoutRuntimeWhenIdle(release, controller.signal, Date.now() + 800);
    await vi.advanceTimersByTimeAsync(800);
    expect(await pending).toBe('busy');
    const protect = vi.fn(async () => 'protected' as const);
    expect(await releaseCloseoutRuntimeWhenIdle(protect, controller.signal, Date.now() + 1000)).toBe('protected');
    expect(protect).toHaveBeenCalledTimes(1);
    release.mockClear();
    const cancelled = releaseCloseoutRuntimeWhenIdle(release, controller.signal, Date.now() + 1000);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('releases only the original dedicated runtimes after a successful delivery, even when one release fails', async () => {
  const calls: string[] = [];
  const sessions = new Map(['parent', 'exec', 'other', 'lane'].map(id => [id, { id } as Session]));
  const retained = vi.fn();
  const input = {
    parent: 'parent', lane: 'lane', signal: new AbortController().signal,
    executions: ['exec', 'exec', 'parent', 'missing', 'other'].map(sessionId => ({ sessionId })),
    runtime: (id: string) => sessions.get(id),
    release: async (id: string, signal: AbortSignal, expected: Session) => {
      calls.push(id);
      expect(signal.aborted).toBe(false);
      expect(expected).toBe(sessions.get(id));
      if (id === 'exec') throw new Error('protected');
    },
    retained,
  };
  await expect(deliverAndReleaseIdleRuntimes({ ...input, publish: async () => { throw new Error('stale'); } })).rejects.toThrow('stale');
  expect(calls).toEqual([]);
  await deliverAndReleaseIdleRuntimes({ ...input, publish: async () => {
    calls.push('published');
    sessions.set('other', { id: 'other' } as Session);
  } });
  expect(calls).toEqual(['published', 'exec', 'lane']);
  expect(retained.mock.calls).toEqual([['exec']]);
});
