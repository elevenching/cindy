import { describe, expect, it, vi } from 'vitest';
import {
  BUDDY_HANDOFF_RULES_MAX_LENGTH,
  buddyHandoffRulesRequestSchema,
} from '../../../shared/appPreferenceControl.js';
import { AccountPreferenceError, type AccountPreferenceRow } from '../../account-preferences/accountPreferencesCore.js';
import {
  BUDDY_HANDOFF_RULES_PREFERENCE_KEY,
  createBuddyHandoffRulesController,
  type BuddyHandoffRulesScope,
} from '../buddyHandoffRulesCore.js';
import { HostSettingsError } from '../operations.js';

function createHarness(initial: Partial<BuddyHandoffRulesScope> = {}) {
  let scope: BuddyHandoffRulesScope = {
    ownerId: 'owner-a',
    generation: 1,
    boundaryPending: false,
    filePath: '/owners/owner-a/buddy-handoff-rules.v1.json',
    cloudEligible: true,
    endpoint: 'https://chat.example.com',
    ...initial,
  };
  const files = new Map<string, string>();
  const remote = new Map<string, { value: unknown; revision: number }>();
  const notifications: string[] = [];
  const warnings: string[] = [];
  let time = 1_700_000_000_000;
  let readImpl: ((key: string, assertCurrent?: () => void) => Promise<AccountPreferenceRow>) | null = null;
  let writeImpl: ((key: string, value: unknown, expectedRevision: number, assertCurrent?: () => void) => Promise<number>) | null = null;

  const controller = createBuddyHandoffRulesController({
    readScope: () => ({ ...scope }),
    readFile: (filePath) => files.get(filePath) ?? null,
    writeFile: (filePath, content) => { files.set(filePath, content); },
    preferences: {
      read: async (key, assertCurrent) => {
        if (readImpl) return readImpl(key, assertCurrent);
        assertCurrent?.();
        const row = remote.get(key);
        return row ? { value: row.value, revision: row.revision } : { value: null, revision: 0 };
      },
      write: async (key, value, expectedRevision, assertCurrent) => {
        if (writeImpl) return writeImpl(key, value, expectedRevision, assertCurrent);
        assertCurrent?.();
        const current = remote.get(key);
        const currentRev = current?.revision ?? 0;
        if (expectedRevision !== currentRev) throw new AccountPreferenceError('REVISION_CONFLICT', 409);
        const nextRev = currentRev + 1;
        remote.set(key, { value, revision: nextRev });
        return nextRev;
      },
    },
    notifyChanged: () => notifications.push(`${scope.ownerId}:${scope.generation}`),
    now: () => ++time,
    warn: (message) => warnings.push(message),
  });

  return {
    controller,
    files,
    remote,
    notifications,
    warnings,
    setScope(next: Partial<BuddyHandoffRulesScope>) {
      scope = { ...scope, ...next };
    },
    setReadImpl(fn: typeof readImpl) {
      readImpl = fn;
    },
    setWriteImpl(fn: typeof writeImpl) {
      writeImpl = fn;
    },
  };
}

describe('buddyHandoffRulesCore', () => {
  it('isolates rules strictly by account and blocks writes during owner transitions', () => {
    const h = createHarness();
    expect(h.controller.readRules()).toBeNull();

    const saved = h.controller.saveRules('Keep user quotes verbatim.\r\nUse current-state snapshots.');
    expect(saved.value).toBe('Keep user quotes verbatim.\nUse current-state snapshots.');
    expect(h.controller.readRules()).toBe('Keep user quotes verbatim.\nUse current-state snapshots.');

    h.setScope({
      ownerId: 'owner-b',
      generation: 2,
      filePath: '/owners/owner-b/buddy-handoff-rules.v1.json',
    });
    expect(h.controller.readRules()).toBeNull();
    expect(h.controller.readSnapshot().value).toBeNull();

    h.setScope({ boundaryPending: true });
    expect(h.controller.readRules()).toBeNull();
    expect(() => h.controller.saveRules('blocked')).toThrowError(HostSettingsError);

    h.setScope({ ownerId: null, boundaryPending: false });
    expect(h.controller.readRules()).toBeNull();
    expect(() => h.controller.saveRules('blocked')).toThrowError(HostSettingsError);
  });

  it('reports local-only scope accurately when not in cloud mode and avoids server calls', async () => {
    const h = createHarness({ cloudEligible: false, endpoint: null });
    const readSpy = vi.spyOn(h.remote, 'get');
    const saved = h.controller.saveRules('Local account rule');
    expect(saved.syncScope).toBe('account-local');
    expect(saved.synced).toBe(false);
    await h.controller.sync('startup');
    expect(readSpy).not.toHaveBeenCalled();
    expect(h.controller.readSnapshot()).toMatchObject({
      value: 'Local account rule',
      syncScope: 'account-local',
      synced: false,
    });
  });

  it('pushes local saves to cloud preferences without changing revision when sync completes', async () => {
    const h = createHarness();
    const beforeSync = h.controller.saveRules('Rule v1');
    expect(beforeSync.syncScope).toBe('account-cloud');
    expect(beforeSync.synced).toBe(false);

    await h.controller.sync('startup');
    const afterSync = h.controller.readSnapshot();
    expect(afterSync.synced).toBe(true);
    expect(afterSync.revision).toBe(beforeSync.revision);
    expect(h.remote.get(BUDDY_HANDOFF_RULES_PREFERENCE_KEY)).toMatchObject({
      revision: 1,
      value: { v: 1, rules: 'Rule v1' },
    });
  });

  it('keeps pendingSync on offline failure and flushes on reconnect, pulling remote updates from other devices', async () => {
    const h = createHarness();
    h.setWriteImpl(async () => {
      throw new Error('offline');
    });
    h.controller.saveRules('Offline rule');
    await h.controller.sync('local-save');
    expect(h.controller.readSnapshot().synced).toBe(false);
    expect(h.warnings.length).toBeGreaterThan(0);

    h.setWriteImpl(null);
    await h.controller.sync('startup');
    expect(h.controller.readSnapshot().synced).toBe(true);
    expect(h.remote.get(BUDDY_HANDOFF_RULES_PREFERENCE_KEY)?.value).toMatchObject({
      rules: 'Offline rule',
    });

    const currentRev = h.remote.get(BUDDY_HANDOFF_RULES_PREFERENCE_KEY)!.revision;
    h.remote.set(BUDDY_HANDOFF_RULES_PREFERENCE_KEY, {
      revision: currentRev + 1,
      value: { v: 1, rules: 'Edited on second device', updatedAt: 9_999_999_999_999 },
    });
    await h.controller.sync('remote');
    expect(h.controller.readRules()).toBe('Edited on second device');
    expect(h.controller.readSnapshot().synced).toBe(true);
  });

  it('discards late cloud responses if the active account changes mid-flight and protects fresh local saves', async () => {
    const h = createHarness();
    let releaseRead!: () => void;
    h.setReadImpl(async (_key, assertCurrent) => {
      await new Promise<void>(resolve => { releaseRead = resolve; });
      assertCurrent?.();
      return { value: { v: 1, rules: 'Owner A remote', updatedAt: 100 }, revision: 1 };
    });

    const inflight = h.controller.sync('startup');
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    const queued = h.controller.sync('remote');
    h.setScope({
      ownerId: 'owner-b',
      generation: 2,
      filePath: '/owners/owner-b/buddy-handoff-rules.v1.json',
    });
    releaseRead();
    h.setReadImpl(null);
    await Promise.all([inflight, queued]);
    expect(h.files.size).toBe(0);
    expect(h.controller.readRules()).toBeNull();

    const h2 = createHarness();
    let releaseSecondRead!: () => void;
    h2.setReadImpl(async () => {
      await new Promise<void>(resolve => { releaseSecondRead = resolve; });
      return { value: { v: 1, rules: 'Stale cloud rule', updatedAt: 100 }, revision: 1 };
    });
    const startupPull = h2.controller.sync('startup');
    await vi.waitFor(() => expect(releaseSecondRead).toBeTypeOf('function'));
    h2.controller.saveRules('Fresh local rule');
    h2.setReadImpl(null);
    releaseSecondRead();
    await startupPull;
    expect(h2.controller.readRules()).toBe('Fresh local rule');
  });

  it('validates schema and length bounds', () => {
    expect(buddyHandoffRulesRequestSchema.safeParse({ operation: 'read' }).success).toBe(true);
    expect(buddyHandoffRulesRequestSchema.safeParse({ operation: 'save', value: 'x', revision: 'r1' }).success).toBe(true);
    expect(buddyHandoffRulesRequestSchema.safeParse({ operation: 'reset', revision: 'r1' }).success).toBe(true);
    expect(buddyHandoffRulesRequestSchema.safeParse({
      operation: 'save',
      value: 'x'.repeat(BUDDY_HANDOFF_RULES_MAX_LENGTH + 1),
      revision: 'r1',
    }).success).toBe(false);
    const h = createHarness();
    expect(() => h.controller.saveRules('a'.repeat(BUDDY_HANDOFF_RULES_MAX_LENGTH + 1))).toThrowError(HostSettingsError);
  });
});
