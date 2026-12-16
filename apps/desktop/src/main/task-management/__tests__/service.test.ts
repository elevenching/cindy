import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ArchiveProtection } from '../eligibility.js';

const h = vi.hoisted(() => ({
  restoredAt: {} as Record<string, number>,
  canRun: true,
  enabled: true,
  queryOne: vi.fn(),
  patch: vi.fn(),
  protection: vi.fn((_sessionId?: string): ArchiveProtection => ({
    ready: true,
    viewed: new Set(),
    drafts: new Set(),
    remoteUnknown: false,
  })),
}));

vi.mock('../../ownerContext.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../ownerContext.js')>(),
  activeDataOwnerId: () => 'owner-1',
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({ queryOne: h.queryOne }),
  getCurrentDbClientSnapshot: () => null,
}));
vi.mock('../../localDb/sessionRouteLock.js', () => ({
  withSessionRouteLock: async (_id: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('../../localDb/sessionRestoreRetention.js', () => ({
  setSessionRestoreObserver: vi.fn(),
}));
vi.mock('../restoreObserver.js', () => ({
  recordTaskArchiveRestores: vi.fn(),
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({
  patchSessionMetaInDb: (...args: unknown[]) => h.patch(...args),
}));
vi.mock('../../localDb/provisionalSessions.js', () => ({
  isProvisionalSession: () => false,
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../store.js', () => ({
  taskManagementScope: () => 'owner-1:1',
  taskManagementStore: {
    read: () => ({ enabled: h.enabled, days: 7 }),
    restoredAt: () => h.restoredAt,
    update: vi.fn(),
    reset: vi.fn(),
  },
}));

import {
  archiveDeliveredDispatchedTask,
  configureTaskArchivePlatform,
  configureTaskArchiveRuntime,
  taskProtectionDetailForBuddyArchive,
  taskProtectionForBuddyArchive,
} from '../service.js';

beforeEach(() => {
  h.restoredAt = {};
  h.canRun = true;
  h.enabled = true;
  h.queryOne.mockReset();
  h.patch.mockReset();
  h.patch.mockResolvedValue({ status: 'archived' });
  h.protection.mockReset();
  h.protection.mockReturnValue({
    ready: true,
    viewed: new Set(),
    drafts: new Set(),
    remoteUnknown: false,
  });
  configureTaskArchivePlatform({
    canRun: () => h.canRun,
    protection: (sessionId) => h.protection(sessionId),
    notice: vi.fn(),
    settingsChanged: vi.fn(),
  });
});

afterEach(() => {
  configureTaskArchiveRuntime(null);
  configureTaskArchivePlatform(null);
});

it('prioritizes restored, disabled, window_unready, draft, and clear accurately for closeout while ignoring viewers', () => {
  h.restoredAt = { s1: 200 };
  expect(taskProtectionDetailForBuddyArchive('s1', 200)).toBe('restored');
  expect(taskProtectionForBuddyArchive('s1', 200)).toBe('restored');

  h.restoredAt = { s1: 199 };
  h.canRun = false;
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'automatic')).toBe('disabled');
  expect(taskProtectionForBuddyArchive('s1', 200, 'automatic')).toBe('temporary');
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'closeout')).toBe('clear');
  expect(h.protection).toHaveBeenLastCalledWith('s1');

  h.canRun = true;
  h.protection.mockReturnValue({
    ready: false,
    viewed: new Set(['s1']),
    drafts: new Set(['s1']),
    remoteUnknown: true,
  });
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'closeout')).toBe('window_unready');

  h.protection.mockReturnValue({
    ready: true,
    viewed: new Set(['s1']),
    drafts: new Set(),
    remoteUnknown: true,
  });
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'closeout')).toBe('clear');
  expect(taskProtectionForBuddyArchive('s1', 200, 'closeout')).toBe('clear');
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'automatic')).toBe('viewed');

  h.protection.mockReturnValue({
    ready: true,
    viewed: new Set(['s1']),
    drafts: new Set(['s1']),
    remoteUnknown: true,
  });
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'closeout')).toBe('draft');

  h.protection.mockReturnValue({
    ready: true,
    viewed: new Set(),
    drafts: new Set(['s1']),
    remoteUnknown: true,
  });
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'closeout')).toBe('draft');

  h.protection.mockReturnValue({
    ready: true,
    viewed: new Set(),
    drafts: new Set(),
    remoteUnknown: true,
  });
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'closeout')).toBe('clear');
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'automatic')).toBe('remote_viewed');
  expect(taskProtectionForBuddyArchive('s1', 200, 'automatic')).toBe('temporary');

  h.protection.mockReturnValue({
    ready: true,
    viewed: new Set(),
    drafts: new Set(),
    remoteUnknown: false,
  });
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'automatic')).toBe('clear');
  expect(h.protection).toHaveBeenLastCalledWith(undefined);
  expect(taskProtectionForBuddyArchive('s1', 200, 'automatic')).toBe('clear');
});

it('returns window_unready when platform is unconfigured in closeout mode', () => {
  configureTaskArchivePlatform(null);
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'closeout')).toBe('window_unready');
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'automatic')).toBe('disabled');
});

const archiveRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'child-1', status: 'active', updatedAt: 100, lastActivityAt: 100, pinnedAt: null, hiddenAt: null,
  source: 'desktop', worktreePath: null, remoteHostId: null, agentDeviceId: null, orcaRole: null,
  orcaRemoteLead: null, activeTurnStartedAt: null, lastTurnEndedAt: 100, automation: 0, goal: 0,
  shared: 0, queued: 0, attached: 0, agentBotExecution: 0, ...overrides,
});

const configureRuntime = (overrides: Partial<{ busy: boolean; waiting: boolean; pending: boolean }> = {}) => {
  configureTaskArchiveRuntime({
    busy: () => overrides.busy ?? false,
    waiting: () => overrides.waiting ?? false,
    pending: async () => overrides.pending ?? false,
  });
};

it('skips delivered task archiving when the official auto-archive switch is off', async () => {
  h.enabled = false;
  configureRuntime();
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('disabled');
  expect(h.queryOne).not.toHaveBeenCalled();
  expect(h.patch).not.toHaveBeenCalled();
});

it('archives an eligible delivered dispatched task with the official idle cutoff guard', async () => {
  configureRuntime();
  h.queryOne.mockResolvedValue(archiveRow());
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('archived');
  expect(h.patch).toHaveBeenCalledWith('child-1', { status: 'archived' }, expect.objectContaining({
    routeLockHeld: true,
    idleArchiveCutoff: 100,
    beforeWrite: expect.any(Function),
  }));
});

it('defers or rejects protected, busy, restored and managed tasks using official eligibility', async () => {
  configureRuntime({ busy: true });
  h.queryOne.mockResolvedValue(archiveRow());
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('deferred');
  expect(h.queryOne).not.toHaveBeenCalled();
  configureRuntime({ waiting: true });
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('deferred');
  configureRuntime({ pending: true });
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('deferred');

  configureRuntime();
  h.protection.mockReturnValue({ ready: true, viewed: new Set(['child-1']), drafts: new Set(), remoteUnknown: false });
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('deferred');
  h.protection.mockReturnValue({ ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false });

  h.restoredAt = { 'child-1': 60 };
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('deferred');
  h.restoredAt = {};

  h.queryOne.mockResolvedValue(archiveRow({ pinnedAt: 10 }));
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('deferred');
  h.queryOne.mockResolvedValue(archiveRow({ automation: 1 }));
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('deferred');
  h.queryOne.mockResolvedValue(archiveRow({ source: 'im' }));
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('ineligible');
  expect(h.patch).not.toHaveBeenCalled();
});

it('aborts before write when protection changes before the atomic archive guard', async () => {
  configureRuntime();
  h.queryOne.mockResolvedValue(archiveRow());
  h.patch.mockImplementation(async (_id: string, _patch: unknown, options: { beforeWrite?: () => boolean }) => {
    expect(options.beforeWrite?.()).toBe(false);
    throw new Error('TASK_ARCHIVE_NO_LONGER_IDLE');
  });
  h.protection
    .mockReturnValueOnce({ ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false })
    .mockReturnValue({ ready: true, viewed: new Set(['child-1']), drafts: new Set(), remoteUnknown: false });
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('deferred');
  expect(h.patch).toHaveBeenCalledOnce();

  configureRuntime();
  h.patch.mockReset();
  h.patch.mockImplementation(async (_id: string, _patch: unknown, options: { beforeWrite?: () => boolean }) => {
    h.enabled = false;
    expect(options.beforeWrite?.()).toBe(false);
    throw new Error('TASK_ARCHIVE_NO_LONGER_IDLE');
  });
  h.protection.mockReset();
  h.protection.mockReturnValue({ ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false });
  h.queryOne.mockResolvedValue(archiveRow());
  await expect(archiveDeliveredDispatchedTask('child-1', 50)).resolves.toBe('deferred');
});
