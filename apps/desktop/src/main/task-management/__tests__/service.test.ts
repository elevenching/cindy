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
  configureTaskArchivePlatform,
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
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'closeout')).toBe('draft');
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'automatic')).toBe('window_unready');
  expect(taskProtectionForBuddyArchive('s2', 200, 'closeout')).toBe('clear');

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

it('allows explicit closeout without a window report but keeps automatic archive disabled', () => {
  configureTaskArchivePlatform(null);
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'closeout')).toBe('clear');
  expect(taskProtectionDetailForBuddyArchive('s1', 200, 'automatic')).toBe('disabled');
});
