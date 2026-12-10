import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  BUDDY_HANDOFF_RULES_MAX_LENGTH,
  type BuddyHandoffRulesSnapshot,
  type BuddyHandoffRulesSyncScope,
} from '../../shared/appPreferenceControl.js';
import {
  isAccountPreferenceConflict,
  type AccountPreferenceRow,
  type AccountPreferences,
} from '../account-preferences/accountPreferencesCore.js';
import { HostSettingsError } from './operations.js';

export const BUDDY_HANDOFF_RULES_FILE_NAME = 'buddy-handoff-rules.v1.json';
export const BUDDY_HANDOFF_RULES_PREFERENCE_KEY = 'buddy.handoff-rules.v1';
const MAX_PUSH_CONFLICT_ATTEMPTS = 4;

export interface BuddyHandoffRulesScope {
  ownerId: string | null;
  generation: number;
  boundaryPending: boolean;
  filePath: string;
  cloudEligible: boolean;
  endpoint: string | null;
}

export interface StoredBuddyHandoffRules {
  version: 1;
  rules: string;
  updatedAt: number;
  endpoint?: string | null;
  cloudRevision?: number;
  pendingSync?: boolean;
}

export interface CloudBuddyHandoffRulesValue {
  v: 1;
  rules: string;
  updatedAt: number;
}

export type BuddyHandoffSyncTrigger = 'startup' | 'remote' | 'local-save';

export interface BuddyHandoffRulesPorts {
  readScope(): BuddyHandoffRulesScope;
  readFile(filePath: string): string | null;
  writeFile(filePath: string, content: string): void;
  preferences: Pick<AccountPreferences, 'read' | 'write'>;
  notifyChanged(): void;
  now(): number;
  warn(message: string, meta?: Record<string, unknown>): void;
}

const storedSchema = z.strictObject({
  version: z.literal(1),
  rules: z.string().max(BUDDY_HANDOFF_RULES_MAX_LENGTH),
  updatedAt: z.number().finite().nonnegative(),
  endpoint: z.string().min(1).max(1024).nullable().optional(),
  cloudRevision: z.number().int().nonnegative().optional(),
  pendingSync: z.boolean().optional(),
});

const cloudValueSchema = z.strictObject({
  v: z.literal(1),
  rules: z.string().max(BUDDY_HANDOFF_RULES_MAX_LENGTH),
  updatedAt: z.number().finite().nonnegative(),
});

class ScopeChangedAbortError extends Error {
  constructor() {
    super('OWNER_CHANGED');
  }
}

function normalizeRulesText(value: string): string {
  const normalized = value.replace(/\r\n?/g, '\n');
  if (normalized.length > BUDDY_HANDOFF_RULES_MAX_LENGTH) {
    throw new HostSettingsError('INVALID_PARAMS');
  }
  return normalized;
}

function parseStored(raw: string | null): StoredBuddyHandoffRules | null {
  if (!raw) return null;
  try {
    const parsed = storedSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function parseStoredBuddyHandoffRules(raw: string | null): string | null {
  return parseStored(raw)?.rules ?? null;
}

function parseCloudValue(value: unknown): CloudBuddyHandoffRulesValue | null {
  const parsed = cloudValueSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function scopeKey(scope: BuddyHandoffRulesScope): string {
  return `${scope.ownerId ?? 'none'}:${scope.generation}:${scope.endpoint ?? ''}`;
}

export function createBuddyHandoffRulesController(ports: BuddyHandoffRulesPorts) {
  const revisionKey = randomBytes(32);
  let hydratedKey: string | null = null;
  let syncQueue: Promise<void> = Promise.resolve();

  function revisionOf(value: string | null): string {
    return createHmac('sha256', revisionKey).update(JSON.stringify(value)).digest('base64url');
  }

  function readStoredRecord(scope: BuddyHandoffRulesScope): StoredBuddyHandoffRules | null {
    if (scope.boundaryPending || !scope.ownerId) return null;
    return parseStored(ports.readFile(scope.filePath));
  }

  function writeStoredRecord(filePath: string, record: StoredBuddyHandoffRules): void {
    ports.writeFile(filePath, `${JSON.stringify(record, null, 2)}\n`);
  }

  function readRules(): string | null {
    const scope = ports.readScope();
    return readStoredRecord(scope)?.rules ?? null;
  }

  function readSnapshot(): BuddyHandoffRulesSnapshot {
    const scope = ports.readScope();
    const stored = readStoredRecord(scope);
    const value = stored ? stored.rules : null;
    const syncScope: BuddyHandoffRulesSyncScope = scope.cloudEligible ? 'account-cloud' : 'account-local';
    const synced = scope.cloudEligible
      ? stored === null
        ? hydratedKey === scopeKey(scope)
        : !stored.pendingSync && typeof stored.cloudRevision === 'number' && stored.endpoint === scope.endpoint
      : false;
    return {
      value,
      revision: revisionOf(value),
      syncScope,
      synced,
    };
  }

  function saveRules(value: string): BuddyHandoffRulesSnapshot {
    const scope = ports.readScope();
    if (scope.boundaryPending || !scope.ownerId) throw new HostSettingsError('OWNER_CHANGED');
    if (typeof value !== 'string') throw new HostSettingsError('INVALID_PARAMS');
    const normalized = normalizeRulesText(value);
    const existing = readStoredRecord(scope);
    const updatedAt = Math.max(ports.now(), (existing?.updatedAt ?? 0) + 1);
    const nextRecord: StoredBuddyHandoffRules = {
      version: 1,
      rules: normalized,
      updatedAt,
      endpoint: scope.endpoint,
      ...(scope.endpoint && existing?.endpoint === scope.endpoint && typeof existing.cloudRevision === 'number'
        ? { cloudRevision: existing.cloudRevision }
        : {}),
      pendingSync: true,
    };
    writeStoredRecord(scope.filePath, nextRecord);
    ports.notifyChanged();
    if (scope.cloudEligible) void sync('local-save');
    return readSnapshot();
  }

  async function runSingleSync(trigger: BuddyHandoffSyncTrigger, startScope: BuddyHandoffRulesScope): Promise<void> {
    if (!startScope.cloudEligible || startScope.boundaryPending || !startScope.ownerId || !startScope.endpoint) return;
    const expectedKey = scopeKey(startScope);
    const assertScope = () => {
      const current = ports.readScope();
      if (!current.cloudEligible || current.boundaryPending || scopeKey(current) !== expectedKey) {
        throw new ScopeChangedAbortError();
      }
    };
    assertScope();
    let remoteRow: AccountPreferenceRow = await ports.preferences.read(BUDDY_HANDOFF_RULES_PREFERENCE_KEY, assertScope);
    assertScope();
    let remote = parseCloudValue(remoteRow.value);

    const targetLocal = readStoredRecord(startScope);

    if (targetLocal?.pendingSync) {
      if (trigger !== 'local-save' && remote && (remote.updatedAt > targetLocal.updatedAt || remote.rules === targetLocal.rules)) {
        writeStoredRecord(startScope.filePath, {
          version: 1,
          rules: remote.rules,
          updatedAt: remote.updatedAt,
          endpoint: startScope.endpoint,
          cloudRevision: remoteRow.revision,
          pendingSync: false,
        });
        hydratedKey = expectedKey;
        ports.notifyChanged();
        return;
      }
      for (let attempt = 0; attempt < MAX_PUSH_CONFLICT_ATTEMPTS; attempt += 1) {
        assertScope();
        const freshLocal = readStoredRecord(startScope);
        if (!freshLocal || !freshLocal.pendingSync) return;
        const payload: CloudBuddyHandoffRulesValue = {
          v: 1,
          rules: freshLocal.rules,
          updatedAt: freshLocal.updatedAt,
        };
        try {
          const nextRev = await ports.preferences.write(
            BUDDY_HANDOFF_RULES_PREFERENCE_KEY,
            payload,
            remoteRow.revision,
            assertScope,
          );
          assertScope();
          const afterWrite = readStoredRecord(startScope);
          hydratedKey = expectedKey;
          if (afterWrite && afterWrite.rules === freshLocal.rules && afterWrite.updatedAt === freshLocal.updatedAt) {
            writeStoredRecord(startScope.filePath, {
              version: 1,
              rules: afterWrite.rules,
              updatedAt: afterWrite.updatedAt,
              endpoint: startScope.endpoint,
              cloudRevision: nextRev,
              pendingSync: false,
            });
            ports.notifyChanged();
          }
          return;
        } catch (error) {
          if (error instanceof ScopeChangedAbortError) return;
          if (!isAccountPreferenceConflict(error) || attempt === MAX_PUSH_CONFLICT_ATTEMPTS - 1) throw error;
          remoteRow = await ports.preferences.read(BUDDY_HANDOFF_RULES_PREFERENCE_KEY, assertScope);
          assertScope();
          remote = parseCloudValue(remoteRow.value);
          const latestLocal = readStoredRecord(startScope);
          if (trigger !== 'local-save' && remote && latestLocal && remote.updatedAt > latestLocal.updatedAt) {
            writeStoredRecord(startScope.filePath, {
              version: 1,
              rules: remote.rules,
              updatedAt: remote.updatedAt,
              endpoint: startScope.endpoint,
              cloudRevision: remoteRow.revision,
              pendingSync: false,
            });
            hydratedKey = expectedKey;
            ports.notifyChanged();
            return;
          }
        }
      }
      return;
    }

    assertScope();
    if (remote) {
      const latestDisk = readStoredRecord(startScope);
      if (latestDisk?.pendingSync) return;
      const changedText = !latestDisk || latestDisk.rules !== remote.rules;
      const changedMeta = !latestDisk
        || latestDisk.cloudRevision !== remoteRow.revision
        || latestDisk.endpoint !== startScope.endpoint;
      if (changedText || changedMeta) {
        writeStoredRecord(startScope.filePath, {
          version: 1,
          rules: remote.rules,
          updatedAt: remote.updatedAt,
          endpoint: startScope.endpoint,
          cloudRevision: remoteRow.revision,
          pendingSync: false,
        });
      }
      hydratedKey = expectedKey;
      if (changedText || changedMeta) ports.notifyChanged();
      return;
    }

    const wasHydrated = hydratedKey === expectedKey;
    hydratedKey = expectedKey;
    if (!wasHydrated) ports.notifyChanged();
  }

  function sync(trigger: BuddyHandoffSyncTrigger = 'startup'): Promise<void> {
    const startScope = ports.readScope();
    const next = syncQueue.then(async () => {
      try {
        await runSingleSync(trigger, startScope);
      } catch (error) {
        if (error instanceof ScopeChangedAbortError) return;
        ports.warn('Buddy handoff rules cloud sync deferred', {
          trigger,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    syncQueue = next;
    return next;
  }

  function ensureHydrated(): void {
    const scope = ports.readScope();
    if (!scope.cloudEligible) return;
    const stored = readStoredRecord(scope);
    if (stored?.pendingSync || hydratedKey !== scopeKey(scope)) {
      void sync('startup');
    }
  }

  return {
    readRules,
    readSnapshot,
    saveRules,
    sync,
    ensureHydrated,
  };
}
