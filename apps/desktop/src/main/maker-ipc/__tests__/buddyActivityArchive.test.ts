import { expect, it, vi } from 'vitest';
import { archiveDeliveredBuddySession, createBuddyArchiveReconciler, type BuddyArchiveProtection } from '../buddyActivityArchive.js';

const native = vi.hoisted(() => ({ patch: vi.fn() }));
vi.mock('../../localDb/ipc/sessions.js', () => ({ patchSessionMetaInDb: native.patch }));

// Unit: exercise the production closeout against the native lifecycle port.
// A later input during the SQLite commit is invisible to the first idle check.
// The generic archive tests don't exercise an activity's identity and release fence.
const finishedReportAt = 1000;
const request = { sessionId: 'child', parentSessionId: 'private-chat', botId: 'bot', finishedReportAt };

function fixture() {
  const row = {
    id: request.sessionId, status: 'active', updatedAt: 1200, lastActivityAt: 1200,
    source: 'desktop', createdBySession: JSON.stringify({ kind: 'session', sessionId: request.parentSessionId }),
    activeTurnStartedAt: 500, lastTurnEndedAt: 1100, userSendAt: 475,
    pinnedAt: null, hiddenAt: null, worktreePath: null as string | null, remoteHostId: null, agentDeviceId: null,
    orcaRole: null, orcaRemoteLead: null, automation: 0, goal: 0, shared: 0, queued: 0, attached: 0,
    duplexProject: 0, botLinked: 0, activeTeam: 0, pendingDecision: 0,
  };
  let busy = false;
  let protection: BuddyArchiveProtection = 'clear';
  native.patch.mockReset().mockImplementation(async (_id, patch, options) => {
    options.beforeWrite();
    row.status = patch.status;
    return row;
  });
  const read = vi.fn(async () => row);
  return {
    row, read, markPending: () => { busy = true; },
    setProtection: (value: BuddyArchiveProtection) => { protection = value; },
    ports: {
      client: { queryOne: read as Parameters<typeof archiveDeliveredBuddySession>[1]['client']['queryOne'] },
      assertCurrent: () => undefined, busy: () => busy, protection: () => protection,
      restoreQueue: async () => true, isTurnLeaseActive: async () => false, hasBackgroundWork: async () => false,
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
  [{ userSendAt: finishedReportAt + 1 }, 'ineligible'],
  [{ activeTurnStartedAt: finishedReportAt + 1 }, 'ineligible'],
])('leaves an execution with protection %o active', async (fields, expected) => {
  const f = fixture();
  Object.assign(f.row, { duplexProject: 1, worktreePath: '/repo/.cindy-worktrees/child' }, fields);
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe(expected);
  expect(f.row.status).toBe('active');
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

// Unit: a single held draft at publication used to consume the only closeout
// attempt. Clearing it must archive via the real guarded writer, without
// repeating the publication. A deliberate restore keeps the task active.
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
