import { expect, it, vi } from 'vitest';
import {
  archiveDeliveredBuddySession,
  archiveDeliveredBuddySessionDetail,
  archiveReadinessBlocker,
  createBuddyArchiveReconciler,
  inspectDeliveredBuddyArchive,
  inspectDeliveredBuddyArchiveDetail,
  type BuddyArchiveProtection,
} from '../buddyActivityArchive.js';
import type { BuddyArchiveProtectionDetail } from '../../task-management/service.js';

const native = vi.hoisted(() => ({ patch: vi.fn() }));
vi.mock('../../localDb/ipc/sessions.js', () => ({ patchSessionMetaInDb: native.patch }));

const finishedReportAt = 1000;
const request = { sessionId: 'child', parentSessionId: 'private-chat', botId: 'bot', finishedReportAt };

function fixture() {
  const row = {
    id: request.sessionId, status: 'active', updatedAt: 1200, lastActivityAt: 1200,
    source: 'desktop', createdBySession: JSON.stringify({ kind: 'session', sessionId: request.parentSessionId }),
    activeTurnStartedAt: 500, lastTurnEndedAt: 1100, userSendAt: 475,
    pinnedAt: null, hiddenAt: null, worktreePath: null as string | null, remoteHostId: null, agentDeviceId: null,
    orcaRole: null, orcaRemoteLead: null, automation: 0, goal: 0, shared: 0, queued: 0, attached: 0,
    duplexProject: 0, botLinked: 0, activeTeam: 0, pendingDecision: 0, directUserFollowUp: 0,
  };
  let busy = false;
  let protection: BuddyArchiveProtection = 'clear';
  const runtime = {
    restoreQueue: vi.fn(async () => true),
    isTurnLeaseActive: vi.fn(async () => false),
    hasBackgroundWork: vi.fn(async () => false),
  };
  native.patch.mockReset().mockImplementation(async (_id, patch, options) => {
    options.beforeWrite();
    row.status = patch.status;
    return row;
  });
  const read = vi.fn(async () => row);
  return {
    row, read, runtime, markPending: () => { busy = true; },
    setProtection: (value: BuddyArchiveProtection) => { protection = value; },
    ports: {
      client: { queryOne: read as Parameters<typeof archiveDeliveredBuddySession>[1]['client']['queryOne'] },
      assertCurrent: () => undefined, busy: () => busy, protection: () => protection,
      ...runtime,
    },
  };
}

it('archives only the idle, delivered execution through the guarded native path', async () => {
  const f = fixture();
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe('archived');
  expect(f.row.status).toBe('archived');
  expect(native.patch).toHaveBeenCalledWith(request.sessionId, { status: 'archived' },
    expect.objectContaining({ routeLockHeld: true, idleArchiveCutoff: f.row.lastActivityAt }));
});

it('archives an idle delivered Agent Bot project with a worktree through its dedicated guard', async () => {
  const f = fixture();
  f.row.worktreePath = '/repo/.cindy-worktrees/child';
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe('deferred');
  f.row.duplexProject = 1;
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe('archived');
  expect(native.patch).toHaveBeenCalledWith(request.sessionId, { status: 'archived' }, expect.objectContaining({
    buddyArchiveGuard: { parentSessionId: request.parentSessionId, botId: request.botId, finishedReportAt },
    idleArchiveCutoff: f.row.lastActivityAt,
  }));
});

it('keeps protected worktree files while archiving only the verified execution', async () => {
  const f = fixture();
  Object.assign(f.row, { duplexProject: 1, worktreePath: '/repo/.cindy-worktrees/child' });
  const preserveFiles = vi.fn(async () => true);
  expect(await archiveDeliveredBuddySession(request, { ...f.ports, preserveFiles })).toBe('archived');
  expect(preserveFiles).toHaveBeenCalledOnce();
  expect(native.patch).toHaveBeenCalledWith(request.sessionId, { status: 'archived' }, expect.objectContaining({
    ownWorktreeOnly: true, preserveFiles: true, buddyArchiveGuard: expect.objectContaining({ parentSessionId: request.parentSessionId }),
  }));
});

it.each([
  [{ queued: 1 }, 'deferred'],
  [{ pendingDecision: 1 }, 'deferred'],
  [{ automation: 1 }, 'deferred'],
  [{ activeTeam: 1 }, 'deferred'],
  [{ lastTurnEndedAt: 0 }, 'deferred'],
  [{ botLinked: 1 }, 'ineligible'],
  [{ directUserFollowUp: 1 }, 'ineligible'],
])('leaves an execution with protection %o active', async (fields, expected) => {
  const f = fixture();
  Object.assign(f.row, { duplexProject: 1, worktreePath: '/repo/.cindy-worktrees/child' }, fields);
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe(expected);
  expect(f.row.status).toBe('active');
  expect(native.patch).not.toHaveBeenCalled();
});

it('archives an idle execution after a post-delivery continuation turn has ended', async () => {
  const f = fixture();
  Object.assign(f.row, {
    duplexProject: 1, worktreePath: '/repo/.cindy-worktrees/child',
    userSendAt: finishedReportAt + 50, activeTurnStartedAt: finishedReportAt + 60, lastTurnEndedAt: finishedReportAt + 80,
  });
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe('archived');
  expect(f.row.status).toBe('archived');
});

it('uses the same readiness for a delivered no-project execution in the inventory and archive', async () => {
  const f = fixture();
  f.row.duplexProject = 1;
  f.setProtection('temporary');
  expect(await inspectDeliveredBuddyArchive(request, f.ports)).toEqual({ state: 'deferred' });
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe('deferred');
  expect(native.patch).not.toHaveBeenCalled();

  f.setProtection('clear');
  expect(await inspectDeliveredBuddyArchive(request, f.ports)).toMatchObject({ state: 'ready' });
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe('archived');
  expect(f.row.status).toBe('archived');
});

it.each([
  ['restoreQueue', false],
  ['isTurnLeaseActive', true],
  ['hasBackgroundWork', true],
] as const)('preserves a genuinely occupied execution when %s returns %s', async (probe, value) => {
  const f = fixture();
  f.row.duplexProject = 1;
  f.runtime[probe].mockResolvedValue(value);
  expect(await inspectDeliveredBuddyArchive(request, f.ports)).toEqual({ state: 'deferred' });
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe('deferred');
  expect(native.patch).not.toHaveBeenCalled();
});

it('preserves input received while the archive commits by restoring through the same route', async () => {
  const f = fixture();
  native.patch.mockImplementationOnce(async (_id, patch, options) => {
    options.beforeWrite();
    f.markPending();
    f.row.status = patch.status;
    return f.row;
  });
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe('ineligible');
  expect(f.row.status).toBe('active');
  expect(native.patch).toHaveBeenLastCalledWith(request.sessionId, { status: 'active' },
    expect.objectContaining({ routeLockHeld: true }));
});

it('retries a published execution after its draft protection clears and respects a manual restore', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const reconciler = createBuddyArchiveReconciler(
      item => archiveDeliveredBuddySession(item, f.ports), vi.fn(),
    );
    f.setProtection('temporary');
    reconciler.track(request);
    await vi.advanceTimersByTimeAsync(10);
    expect(f.row.status).toBe('active');
    expect(native.patch).not.toHaveBeenCalled();
    f.setProtection('clear');
    reconciler.nudge(request.sessionId);
    await vi.advanceTimersByTimeAsync(300);
    expect(f.row.status).toBe('archived');

    f.row.status = 'active';
    f.setProtection('restored');
    reconciler.track(request);
    await vi.runAllTimersAsync();
    expect(f.row.status).toBe('active');
    expect(native.patch).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ['viewed', 'viewed'],
  ['draft', 'draft'],
  ['remote_viewed', 'remote_viewed'],
  ['window_unready', 'window_unready'],
] as const)('reports explicit closeout deferral reason for protection detail %s', async (protectionDetail, expectedReason) => {
  const f = fixture();
  f.row.duplexProject = 1;
  const ports = {
    ...f.ports,
    protectionDetail: () => protectionDetail as BuddyArchiveProtectionDetail,
  };
  expect(await inspectDeliveredBuddyArchiveDetail(request, ports)).toEqual({
    state: 'deferred',
    reason: expectedReason,
    detail: protectionDetail,
    blocker: 'busy',
  });
  expect(await archiveDeliveredBuddySessionDetail(request, ports)).toEqual({
    outcome: 'deferred',
    reason: expectedReason,
    detail: protectionDetail,
  });
  expect(native.patch).not.toHaveBeenCalled();
});

it('preserves the exact protection reason if protection engages right before commit', async () => {
  const f = fixture();
  f.row.duplexProject = 1;
  let detail: BuddyArchiveProtectionDetail = 'clear';
  const ports = {
    ...f.ports,
    protectionDetail: () => detail,
    preserveFiles: vi.fn(async () => {
      detail = 'remote_viewed';
      return false;
    }),
  };
  expect(await archiveDeliveredBuddySessionDetail(request, ports)).toEqual({
    outcome: 'deferred',
    reason: 'remote_viewed',
    detail: 'remote_viewed',
  });
  expect(f.row.status).toBe('active');
});

it.each([
  [{ activeTeam: 1 }, 'deferred', 'team', 'active_team'],
  [{ orcaRole: 'lead' }, 'ineligible', 'team', 'orca_managed'],
  [{ shared: 1 }, 'deferred', 'shared', 'eligibility:shared'],
  [{ remoteHostId: 'remote-box' }, 'ineligible', 'remote', 'remote_execution'],
  [{ directUserFollowUp: 1 }, 'ineligible', 'follow_up', 'direct_user_follow_up'],
])('classifies archive occupancy %o as blocker %s', async (fields, state, blocker, detail) => {
  const f = fixture();
  f.row.duplexProject = 1;
  Object.assign(f.row, fields);
  const readiness = await inspectDeliveredBuddyArchiveDetail(request, f.ports);
  expect(readiness).toMatchObject({ state, ...(state === 'deferred' && { detail }), ...(state === 'ineligible' && { detail }) });
  expect(archiveReadinessBlocker(readiness)).toBe(blocker);
  expect(await archiveDeliveredBuddySession(request, f.ports)).not.toBe('archived');
  expect(f.row.status).toBe('active');
});

it.each([['automation', 'automation'], ['pendingDecision', 'pending_decision']] as const)(
  'preserves the blocker for %s', async (key, blocker) => {
    const f = fixture();
    Object.assign(f.row, { [key]: 1 });
    expect(await inspectDeliveredBuddyArchiveDetail(request, f.ports)).toMatchObject({ state: 'deferred', blocker });
  });
