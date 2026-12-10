import { lstatSync } from 'node:fs';

import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { schedules } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

export const MAX_SCHEDULED_BOT_OWNERS = 2048;

export interface ScheduledBotOwnerRecord {
  scheduleId: string;
  botId: string;
  sourceSessionId?: string;
  updatedAt: string;
}

interface ScheduledBotOwnerStoreData {
  entries: ScheduledBotOwnerRecord[];
}

function isBoundedId(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function isValidRecord(value: unknown): value is ScheduledBotOwnerRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<ScheduledBotOwnerRecord>;
  return (
    isBoundedId(record.scheduleId, 128) &&
    record.scheduleId === record.scheduleId.trim() &&
    isBoundedId(record.botId, 128) &&
    record.botId === record.botId.trim() &&
    (record.sourceSessionId === undefined ||
      (isBoundedId(record.sourceSessionId, 256) && record.sourceSessionId === record.sourceSessionId.trim())) &&
    typeof record.updatedAt === 'string' &&
    Number.isFinite(Date.parse(record.updatedAt))
  );
}

const ownerStore = createOverrideSettingsFile<ScheduledBotOwnerStoreData>({
  filePath: () => ownerScopedUserDataPath('scheduled-bot-owners.json'),
  scopeKey: activeOwnerScopeKey,
  label: 'scheduled-bot-owners',
  defaults: { entries: [] },
  maxBytes: 512 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  logReadErrorDetails: false,
  log: createLogger('scheduled-bot-owners'),
  normalize(raw) {
    const entries = (raw as Partial<ScheduledBotOwnerStoreData> | null)?.entries;
    if (!Array.isArray(entries) || entries.length > MAX_SCHEDULED_BOT_OWNERS || entries.some((entry) => !isValidRecord(entry))) {
      throw new Error('Invalid scheduled bot owner store');
    }
    const deduped = new Map<string, ScheduledBotOwnerRecord>();
    for (const entry of entries) {
      deduped.set(entry.scheduleId, entry);
    }
    return { entries: [...deduped.values()] };
  },
});

let cachedEntries: { identity: string; byScheduleId: Map<string, ScheduledBotOwnerRecord> } | null = null;

export function __resetScheduledBotOwnerStoreCacheForTests(): void {
  cachedEntries = null;
}

function readCachedMap(): Map<string, ScheduledBotOwnerRecord> | null {
  try {
    const filePath = ownerScopedUserDataPath('scheduled-bot-owners.json');
    let stat;
    try {
      stat = lstatSync(filePath, { bigint: true });
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? new Map() : null;
    }
    if (!stat.isFile()) return new Map();
    const identity = JSON.stringify([
      filePath,
      activeOwnerScopeKey(),
      String(stat.ino),
      String(stat.ctimeNs),
      String(stat.mtimeNs),
      String(stat.size),
    ]);
    if (cachedEntries?.identity !== identity) {
      const snapshot = ownerStore.inspect();
      if (snapshot.status !== 'ready') return null;
      cachedEntries = {
        identity,
        byScheduleId: new Map(snapshot.value.entries.map((entry) => [entry.scheduleId, entry])),
      };
    }
    return cachedEntries.byScheduleId;
  } catch {
    return null;
  }
}

export function readScheduledBotOwner(scheduleId: string): ScheduledBotOwnerRecord | null {
  const normalized = scheduleId.trim();
  if (!normalized || normalized.length > 128) return null;
  const map = readCachedMap();
  return map?.get(normalized) ?? null;
}

export function listScheduledBotOwners(): ScheduledBotOwnerRecord[] {
  const map = readCachedMap();
  return map ? [...map.values()] : [];
}

export async function writeScheduledBotOwner(
  scheduleId: string,
  owner: { botId: string; sourceSessionId?: string },
  assertCurrent?: () => void,
): Promise<void> {
  const cleanScheduleId = scheduleId.trim();
  const cleanBotId = owner.botId.trim();
  const cleanSourceSessionId = owner.sourceSessionId?.trim();
  if (!cleanScheduleId || cleanScheduleId.length > 128) {
    throw new Error('Invalid scheduleId for scheduled bot owner');
  }
  if (!cleanBotId || cleanBotId.length > 128) {
    throw new Error('Invalid botId for scheduled bot owner');
  }
  if (cleanSourceSessionId !== undefined && (!cleanSourceSessionId || cleanSourceSessionId.length > 256)) {
    throw new Error('Invalid sourceSessionId for scheduled bot owner');
  }
  assertCurrent?.();

  let liveIds: Set<string> | undefined;
  const before = ownerStore.inspect();
  if (before.status === 'ready' && before.value.entries.length >= MAX_SCHEDULED_BOT_OWNERS - 1) {
    const db = getCurrentDbClientSnapshot()?.client.drizzle;
    if (db) {
      liveIds = new Set((await db.select({ id: schedules.id }).from(schedules)).map((row) => row.id));
      assertCurrent?.();
    }
  }

  const nextRecord: ScheduledBotOwnerRecord = {
    scheduleId: cleanScheduleId,
    botId: cleanBotId,
    ...(cleanSourceSessionId ? { sourceSessionId: cleanSourceSessionId } : {}),
    updatedAt: new Date().toISOString(),
  };

  await ownerStore.commitAtomic(
    ({ value }) => {
      const remaining = value.entries
        .filter((entry) => entry.scheduleId !== cleanScheduleId && (!liveIds || liveIds.has(entry.scheduleId)))
        .slice(-(MAX_SCHEDULED_BOT_OWNERS - 1));
      return {
        set: {
          entries: [...remaining, nextRecord],
        },
      };
    },
    { assertCurrent },
  );
  cachedEntries = null;
}

export async function deleteScheduledBotOwner(
  scheduleId: string,
  assertCurrent?: () => void,
): Promise<void> {
  const cleanScheduleId = scheduleId.trim();
  if (!cleanScheduleId || cleanScheduleId.length > 128) return;
  assertCurrent?.();
  const current = readCachedMap();
  if (current && !current.has(cleanScheduleId)) return;

  await ownerStore.commitAtomic(
    ({ value }) => {
      const remaining = value.entries.filter((entry) => entry.scheduleId !== cleanScheduleId);
      if (remaining.length === value.entries.length) return {};
      return {
        set: {
          entries: remaining,
        },
      };
    },
    { assertCurrent },
  );
  cachedEntries = null;
}
