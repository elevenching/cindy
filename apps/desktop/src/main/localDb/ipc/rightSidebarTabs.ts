import { createId } from '@paralleldrive/cuid2';
import { and, asc, eq, exists, inArray, sql } from 'drizzle-orm';
import type { getDbClient } from '../client/current.js';
import { rightSidebarTabs, sessions } from '../schema.js';
import { MAX_STATE_JSON_BYTES } from '../../../shared/rightSidebarTabState.js';
import { requireObject, requireString, throwIpcError } from '../../utils/ipcValidate.js';
const MAX_TABS_PER_SESSION = 20;
const SINGLETON_TAB_KINDS = new Set(['subagents']);

export interface TabRow {
  id: string;
  sessionId: string;
  kind: string;
  position: number;
  state: unknown;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

function parseState(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function rowToTab(row: typeof rightSidebarTabs.$inferSelect): TabRow {
  return {
    id: row.id,
    sessionId: row.sessionId,
    kind: row.kind,
    position: row.position,
    state: parseState(row.state),
    isActive: row.isActive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function requireInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throwIpcError('INVALID_PARAMS', `${name} must be a non-negative integer`);
  }
  return value;
}

function serializeState(value: unknown): string {
  if (value === undefined) return '{}';
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throwIpcError('INVALID_PARAMS', 'tab state must be JSON-serializable');
  }
  if (typeof json !== 'string') {
    throwIpcError('INVALID_PARAMS', 'tab state must be JSON-serializable');
  }
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > MAX_STATE_JSON_BYTES) {
    throwIpcError(
      'RIGHT_SIDEBAR_STATE_TOO_LARGE',
      `tab state JSON too large: ${bytes} bytes (limit ${MAX_STATE_JSON_BYTES})`,
    );
  }
  return json;
}

type TabsDatabase = ReturnType<typeof getDbClient>['drizzle'];
const sessionWrites = new WeakMap<TabsDatabase, Map<string, Promise<unknown>>>();

function serializeSession<T>(db: TabsDatabase, sessionId: string, action: () => Promise<T>): Promise<T> {
  const queue = sessionWrites.get(db) ?? new Map<string, Promise<unknown>>();
  sessionWrites.set(db, queue);
  const previous = queue.get(sessionId);
  const result = previous ? previous.then(action, action) : action();
  queue.set(sessionId, result);
  return result.finally(() => {
    if (queue.get(sessionId) === result) queue.delete(sessionId);
  });
}

function isActivity(tab: TabRow) {
  return tab.kind === 'dm-thread' && (tab.state as { activity?: unknown } | null)?.activity === true;
}

async function restoreTabs(
  db: TabsDatabase,
  sessionId: string,
  tabs: TabRow[],
  isPoppedOut: (id: string) => boolean,
) {
  const active = tabs.filter(tab => tab.isActive);
  if (active.length > 1) {
    const latest = active.reduce((a, b) => a.updatedAt >= b.updatedAt ? a : b);
    await db.update(rightSidebarTabs)
      .set({ isActive: sql`${rightSidebarTabs.id} = ${latest.id}` })
      .where(eq(rightSidebarTabs.sessionId, sessionId));
    tabs = tabs.map(tab => ({ ...tab, isActive: tab.id === latest.id }));
  }
  const panel = tabs.find(tab => tab.kind === 'bot-glance');
  if (panel && isPoppedOut(panel.id)) return tabs;
  const previous = (panel?.state ?? {}) as Record<string, unknown>;
  if (previous.deviceId) return tabs;
  const activities = tabs.filter(tab => {
    if (!isActivity(tab) || isPoppedOut(tab.id)) return false;
    const legacy = tab.state as Record<string, unknown>;
    return !legacy.deviceId && (!legacy.rootSessionId || legacy.rootSessionId === sessionId)
      && (!previous.botId || !legacy.botId || previous.botId === legacy.botId);
  });
  if (!activities.length) return tabs;
  const selected = activities.find(tab => tab.isActive) ?? activities.reduce((previous, next) =>
    previous.updatedAt > next.updatedAt ? previous : next);
  const legacy = selected.state as Record<string, unknown>;
  if (activities.some(tab => {
    const other = tab.state as Record<string, unknown>;
    return other.botId && other.botId !== legacy.botId;
  })) return tabs;
  const keep = panel ?? selected;
  const state = {
    ...previous,
    botId: previous.botId ?? legacy.botId,
    activeSubTab: !panel || selected.isActive ? 'goals' : previous.activeSubTab ?? 'overview',
    selectedGoalId: !selected.isActive && previous.selectedGoalId !== undefined ? previous.selectedGoalId
      : !legacy.activityList && typeof legacy.rootClientId === 'string' ? legacy.rootClientId : null,
  };
  const updated = { ...keep, kind: 'bot-glance', state, isActive: selected.isActive || keep.isActive };
  await db.update(rightSidebarTabs).set({ kind: updated.kind, state: serializeState(state), isActive: updated.isActive })
    .where(and(eq(rightSidebarTabs.id, keep.id), eq(rightSidebarTabs.sessionId, sessionId)));
  tabs = tabs.map(tab => tab === keep ? updated : tab);
  const redundant = activities.filter(tab => tab !== keep).map(tab => tab.id);
  if (!redundant.length) return tabs;
  await db.delete(rightSidebarTabs).where(and(
    eq(rightSidebarTabs.sessionId, sessionId),
    eq(rightSidebarTabs.kind, 'dm-thread'),
    inArray(rightSidebarTabs.id, redundant),
  ));
  const retained = tabs.filter(tab => !redundant.includes(tab.id));
  const positions = retained.map((tab, index) => sql`when ${tab.id} then ${index}`);
  await db.update(rightSidebarTabs)
    .set({ position: sql`case ${rightSidebarTabs.id} ${sql.join(positions, sql.raw(' '))} else ${rightSidebarTabs.position} end` })
    .where(eq(rightSidebarTabs.sessionId, sessionId));
  return retained.map((tab, position) => ({ ...tab, position }));
}

export function createRightSidebarTabsService(deps: {
  getDb: () => TabsDatabase;
  isPoppedOut?: (id: string) => boolean;
  changed: (sessionId: string) => void;
}) {
  function ordered<T>(action: (obj: Record<string, unknown>, db: TabsDatabase, sessionId: string) => Promise<T>) {
    return async (payload: unknown) => {
      const obj = requireObject(payload, 'tab payload');
      const sessionId = requireString(obj.sessionId, 'sessionId');
      const db = deps.getDb();
      return serializeSession(db, sessionId, () => action(obj, db, sessionId));
    };
  }

  return {
  'list': ordered(async (_obj, db, sessionId) => {
    const sessionExists = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (sessionExists.length === 0) {
      return {
        tabs: [],
        activeTabId: null,
        persistable: false,
      };
    }
    const rows = await db
      .select()
      .from(rightSidebarTabs)
      .where(eq(rightSidebarTabs.sessionId, sessionId))
      .orderBy(asc(rightSidebarTabs.position));
    const saved = rows.map(rowToTab);
    const tabs = deps.isPoppedOut ? await restoreTabs(db, sessionId, saved, deps.isPoppedOut) : saved;
    if (tabs !== saved) deps.changed(sessionId);
    const activeRow = tabs.find((r) => r.isActive);
    return {
      tabs,
      activeTabId: activeRow?.id ?? null,
      persistable: true,
    };
  }),

  'ensure-singleton': ordered(async (obj, db, sessionId) => {
    const kind = requireString(obj.kind, 'kind');
    if (!SINGLETON_TAB_KINDS.has(kind)) {
      throwIpcError('INVALID_PARAMS', `${kind} is not a singleton tab kind`);
    }
    const stateJson = serializeState(obj.state);
    const sessionExists = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (sessionExists.length === 0) {
      return { tab: null, created: false, persistable: false };
    }
    const [existing] = await db
      .select()
      .from(rightSidebarTabs)
      .where(and(eq(rightSidebarTabs.sessionId, sessionId), eq(rightSidebarTabs.kind, kind)))
      .limit(1);
    if (existing) {
      return { tab: rowToTab(existing), created: false, persistable: true };
    }
    const current = await db
      .select({ id: rightSidebarTabs.id })
      .from(rightSidebarTabs)
      .where(eq(rightSidebarTabs.sessionId, sessionId));
    if (current.length >= MAX_TABS_PER_SESSION) {
      throwIpcError(
        'RIGHT_SIDEBAR_TOO_MANY_TABS',
        `session ${sessionId} already has ${MAX_TABS_PER_SESSION} tabs (limit reached)`,
      );
    }
    const now = Date.now();
    const id = `t_${createId()}`;
    await db
      .insert(rightSidebarTabs)
      .values({
        id,
        sessionId,
        kind,
        position: current.length,
        state: stateJson,
        isActive: false,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
    const [canonical] = await db
      .select()
      .from(rightSidebarTabs)
      .where(and(eq(rightSidebarTabs.sessionId, sessionId), eq(rightSidebarTabs.kind, kind)))
      .limit(1);
    if (!canonical) throw new Error(`failed to ensure ${kind} tab for session ${sessionId}`);
    const created = canonical.id === id;
    if (created) deps.changed(sessionId);
    return {
      tab: rowToTab(canonical),
      created,
      persistable: true,
    };
  }),

  'upsert': ordered(async (obj, db, sessionId) => {
    const id = requireString(obj.id, 'id');
    const kind = requireString(obj.kind, 'kind');
    const position = requireInt(obj.position, 'position');
    const stateJson = serializeState(obj.state);
    const existing = await db
      .select({ id: rightSidebarTabs.id })
      .from(rightSidebarTabs)
      .where(eq(rightSidebarTabs.sessionId, sessionId));
    const isNew = !existing.some((r) => r.id === id);
    if (isNew && existing.length >= MAX_TABS_PER_SESSION) {
      throwIpcError(
        'RIGHT_SIDEBAR_TOO_MANY_TABS',
        `session ${sessionId} already has ${MAX_TABS_PER_SESSION} tabs (limit reached)`,
      );
    }
    const now = Date.now();
    await db
      .insert(rightSidebarTabs)
      .values({
        id,
        sessionId,
        kind,
        position,
        state: stateJson,
        isActive: false,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: rightSidebarTabs.id,
        set: { kind, position, state: stateJson, updatedAt: now },
      });
    deps.changed(sessionId);
    return { ok: true };
  }),

  'close': async (payload: unknown, context?: { trustedNativeClient?: boolean }) => {
    const obj = requireObject(payload, 'close payload');
    const id = requireString(obj.id, 'id');
    const db = deps.getDb();
    const [tab] = await db
      .select({ id: rightSidebarTabs.id, sessionId: rightSidebarTabs.sessionId, kind: rightSidebarTabs.kind })
      .from(rightSidebarTabs)
      .where(eq(rightSidebarTabs.id, id))
      .limit(1);
    if (!tab) {
      throwIpcError('NOT_FOUND', `tab ${id} not found`);
    }
    if (tab.kind === 'terminal' && context?.trustedNativeClient !== true) {
      throwIpcError('PERMISSION_DENIED', 'A trusted native window is required to close a terminal');
    }
    return serializeSession(db, tab.sessionId, async () => {
      await db.delete(rightSidebarTabs).where(and(
        eq(rightSidebarTabs.id, id), eq(rightSidebarTabs.sessionId, tab.sessionId), eq(rightSidebarTabs.kind, tab.kind),
      ));
      deps.changed(tab.sessionId);
      return { ok: true };
    });
  },

  'setActive': ordered(async (obj, db, sessionId) => {
    const targetId = obj.id === null ? null : requireString(obj.id, 'id');
    const targetExists = targetId === null ? undefined : exists(
      db.select({ id: rightSidebarTabs.id }).from(rightSidebarTabs)
        .where(and(eq(rightSidebarTabs.id, targetId), eq(rightSidebarTabs.sessionId, sessionId))),
    );
    const updated = await db.update(rightSidebarTabs)
      .set({
        isActive: targetId === null ? false : sql`${rightSidebarTabs.id} = ${targetId}`,
        updatedAt: sql`case when ${rightSidebarTabs.id} = ${targetId} then ${Date.now()} else ${rightSidebarTabs.updatedAt} end`,
      })
      .where(and(eq(rightSidebarTabs.sessionId, sessionId), targetExists))
      .returning({ id: rightSidebarTabs.id });
    if (targetId !== null && !updated.length) {
      throwIpcError('NOT_FOUND', `tab ${targetId} not found in session ${sessionId}`);
    }
    deps.changed(sessionId);
    return { ok: true };
  }),

  'reorder': ordered(async (obj, db, sessionId) => {
    if (!Array.isArray(obj.orderedIds)) {
      throwIpcError('INVALID_PARAMS', 'orderedIds must be an array');
    }
    const orderedIds: string[] = (obj.orderedIds as unknown[]).map((id, i) => {
      if (typeof id !== 'string' || id === '') {
        throwIpcError('INVALID_PARAMS', `orderedIds[${i}] must be a non-empty string`);
      }
      return id;
    });
    const now = Date.now();
    for (let i = 0; i < orderedIds.length; i++) {
      await db
        .update(rightSidebarTabs)
        .set({ position: i, updatedAt: now })
        .where(
          and(eq(rightSidebarTabs.id, orderedIds[i]), eq(rightSidebarTabs.sessionId, sessionId)),
        );
    }
    deps.changed(sessionId);
    return { ok: true };
  }),

  };
}
