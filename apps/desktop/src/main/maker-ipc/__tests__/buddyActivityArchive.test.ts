import { expect, it, vi } from 'vitest';
import { archiveDeliveredBuddySession } from '../buddyActivityArchive.js';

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
    pinnedAt: null, hiddenAt: null, worktreePath: null, remoteHostId: null, agentDeviceId: null,
    orcaRole: null, orcaRemoteLead: null, automation: 0, goal: 0, shared: 0, queued: 0, attached: 0,
    botLinked: 0, activeTeam: 0, pendingDecision: 0,
  };
  let runtime: 'idle' | 'protected' = 'idle';
  native.patch.mockReset().mockImplementation(async (_id, patch, options) => {
    options.beforeWrite();
    row.status = patch.status;
    return row;
  });
  const read = vi.fn(async () => row);
  return {
    row, read, markPending: () => { runtime = 'protected'; },
    ports: {
      client: { queryOne: read as Parameters<typeof archiveDeliveredBuddySession>[1]['client']['queryOne'] },
      assertCurrent: () => undefined, runtime: () => runtime, protection: () => false,
      restoreQueue: async () => true, isTurnLeaseActive: async () => false, hasBackgroundWork: async () => false,
    },
  };
}

it('archives only the idle, delivered execution through the guarded native path', async () => {
  const f = fixture();
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe(true);
  expect(f.row.status).toBe('archived');
  expect(native.patch).toHaveBeenCalledWith(request.sessionId, { status: 'archived' },
    expect.objectContaining({ routeLockHeld: true, idleArchiveCutoff: f.row.lastActivityAt }));
});

it.each([
  { queued: 1 },
  { pendingDecision: 1 },
  { automation: 1 },
  { activeTeam: 1 },
  { botLinked: 1 },
  { userSendAt: finishedReportAt + 1 },
])('leaves an execution with protection %o active', async fields => {
  const f = fixture();
  Object.assign(f.row, fields);
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe(false);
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
  expect(await archiveDeliveredBuddySession(request, f.ports)).toBe(false);
  expect(f.row.status).toBe('active');
  expect(native.patch).toHaveBeenLastCalledWith(request.sessionId, { status: 'active' },
    expect.objectContaining({ routeLockHeld: true }));
});
