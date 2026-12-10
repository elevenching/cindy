import { and, eq, inArray, isNull, ne } from 'drizzle-orm';

import type { Logger, Schedule } from '@cindy/maker-scheduler';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

import {
  buildSessionCreatedBy,
  parseSessionCreatedBy,
  serializeSessionCreatedBy,
  type SessionCreatedBy,
} from '../../shared/sessionOrigin.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { botDelegations, botProfiles, botSessionLinks, scheduleRuns, sessions } from '../localDb/schema.js';
import { readTaskResponsibilities, setTaskResponsibility } from '../maker-ipc/botTaskResponsibility.js';
import {
  listScheduledBotOwners,
  readScheduledBotOwner,
  type ScheduledBotOwnerRecord,
} from './botOwnerStore.js';
import { readOwnTeammateProject } from './ownTeammateProject.js';

export type SchedulerBotOwnerDb = DbClient['drizzle'];

export interface ResolvedScheduledBotOwner {
  botId: string;
  botName: string;
  sourceSessionId: string;
  sourceTitle: string;
}

export async function resolveBotProfileForScheduleOwner(
  botId: string,
  db: SchedulerBotOwnerDb = getDbClient().drizzle,
): Promise<ResolvedScheduledBotOwner | null> {
  const cleanBotId = botId.trim();
  if (!cleanBotId) return null;
  const [profile] = await db
    .select({
      id: botProfiles.id,
      displayName: botProfiles.displayName,
      status: botProfiles.status,
      hiddenAt: botProfiles.hiddenAt,
      canonicalSessionId: botProfiles.canonicalSessionId,
    })
    .from(botProfiles)
    .where(eq(botProfiles.id, cleanBotId))
    .limit(1);
  if (!profile || profile.status === 'deleting' || profile.hiddenAt != null) return null;

  let canonicalSessionId = profile.canonicalSessionId;
  if (!canonicalSessionId) {
    const [canonicalLink] = await db
      .select({ sessionId: botSessionLinks.sessionId })
      .from(botSessionLinks)
      .where(
        and(
          eq(botSessionLinks.botId, profile.id),
          eq(botSessionLinks.role, 'canonical'),
          isNull(botSessionLinks.archivedAt),
        ),
      )
      .limit(1);
    canonicalSessionId = canonicalLink?.sessionId ?? null;
  }
  const botName = profile.displayName || profile.id;
  return {
    botId: profile.id,
    botName,
    sourceSessionId: canonicalSessionId ?? `bot:${profile.id}`,
    sourceTitle: botName,
  };
}

export async function resolveCallerBotOwnerForSchedule(
  callerSessionId: string,
  db: SchedulerBotOwnerDb = getDbClient().drizzle,
): Promise<{ botId: string; sourceSessionId: string } | null> {
  const cleanCallerId = callerSessionId.trim();
  if (!cleanCallerId) return null;

  const [link] = await db
    .select({
      botId: botSessionLinks.botId,
      profileStatus: botProfiles.status,
    })
    .from(botSessionLinks)
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(
      and(
        eq(botSessionLinks.sessionId, cleanCallerId),
        isNull(botSessionLinks.archivedAt),
        inArray(botSessionLinks.role, ['canonical', 'thread', 'channel', 'group', 'routine', 'collab']),
        ne(botProfiles.status, 'deleting'),
        isNull(botProfiles.hiddenAt),
      ),
    )
    .limit(1);
  if (link?.botId) {
    return { botId: link.botId, sourceSessionId: cleanCallerId };
  }

  const [sessionRow] = await db
    .select({
      createdBySession: sessions.createdBySession,
    })
    .from(sessions)
    .where(eq(sessions.id, cleanCallerId))
    .limit(1);
  const origin = parseSessionCreatedBy(sessionRow?.createdBySession ?? null);
  if (origin?.botId) {
    const [profile] = await db
      .select({ id: botProfiles.id, status: botProfiles.status, hiddenAt: botProfiles.hiddenAt })
      .from(botProfiles)
      .where(eq(botProfiles.id, origin.botId))
      .limit(1);
    if (profile && profile.status !== 'deleting' && profile.hiddenAt == null) {
      return { botId: profile.id, sourceSessionId: cleanCallerId };
    }
    return null;
  }
  if (origin?.groupId) {
    return null;
  }

  const delegations = await db
    .select({
      botId: botDelegations.requestingBotId,
    })
    .from(botDelegations)
    .innerJoin(botProfiles, eq(botProfiles.id, botDelegations.requestingBotId))
    .where(
      and(
        eq(botDelegations.childSessionId, cleanCallerId),
        ne(botProfiles.status, 'deleting'),
        isNull(botProfiles.hiddenAt),
      ),
    );
  const distinctBotIds = [...new Set(delegations.map((row) => row.botId))];
  if (distinctBotIds.length === 1) {
    return { botId: distinctBotIds[0]!, sourceSessionId: cleanCallerId };
  }
  return null;
}

export async function resolveScheduledBotOwner(
  schedule: Pick<Schedule, 'id' | 'workingDir' | 'workspaceKind'>,
  deps?: {
    readStored?: (scheduleId: string) => ScheduledBotOwnerRecord | null;
    readOwnProject?: typeof readOwnTeammateProject;
    db?: SchedulerBotOwnerDb;
  },
): Promise<ResolvedScheduledBotOwner | null> {
  const db = deps?.db ?? getDbClient().drizzle;
  const readStored = deps?.readStored ?? readScheduledBotOwner;
  const stored = readStored(schedule.id);
  if (stored) {
    return resolveBotProfileForScheduleOwner(stored.botId, db);
  }
  if (schedule.workspaceKind !== 'dialogue' && schedule.workingDir) {
    const ownProject = await (deps?.readOwnProject ?? readOwnTeammateProject)(schedule.workingDir);
    if (ownProject?.botId) {
      return resolveBotProfileForScheduleOwner(ownProject.botId, db);
    }
  }
  return null;
}

export function buildBotScheduledSessionOrigin(owner: ResolvedScheduledBotOwner): SessionCreatedBy | undefined {
  return (
    buildSessionCreatedBy({
      sessionId: owner.sourceSessionId,
      title: owner.sourceTitle,
      botId: owner.botId,
      botName: owner.botName,
    }) ?? undefined
  );
}

export async function recordBotScheduledSessionResponsibility(
  botId: string,
  sessionId: string,
  deps?: {
    userDataRoot?: string;
    assertCurrent?: () => void;
    onChanged?: (botId: string) => void;
  },
): Promise<void> {
  const assertCurrent = deps?.assertCurrent ?? (() => {});
  assertCurrent();
  const root = deps?.userDataRoot ?? ownerScopedUserDataPath();
  const existing = await readTaskResponsibilities(root, botId);
  assertCurrent();
  if (existing[sessionId]?.created === true) return;
  const responsible = existing[sessionId]?.responsible ?? true;
  await setTaskResponsibility(root, botId, sessionId, responsible, assertCurrent, { created: true });
  deps?.onChanged?.(botId);
}

export interface ReconcileBotScheduledSessionsPorts {
  db?: SchedulerBotOwnerDb;
  userDataRoot?: string;
  assertCurrent?: () => void;
  broadcastSessionPatched: (sessionId: string, patch: Record<string, unknown>) => void;
  onBotResponsibilityChanged?: (botId: string) => void;
  resolveOwner?: (
    schedule: Pick<Schedule, 'id' | 'workingDir' | 'workspaceKind'>,
  ) => Promise<ResolvedScheduledBotOwner | null>;
  logger?: Logger;
}

export async function reconcileBotScheduledSessionsForSchedule(
  schedule: Pick<Schedule, 'id' | 'workingDir' | 'workspaceKind' | 'targetSessionId'>,
  ports: ReconcileBotScheduledSessionsPorts,
): Promise<string[]> {
  const assertCurrent = ports.assertCurrent ?? (() => {});
  assertCurrent();
  const db = ports.db ?? getDbClient().drizzle;
  const userDataRoot = ports.userDataRoot ?? ownerScopedUserDataPath();
  const owner = await (ports.resolveOwner ?? ((s) => resolveScheduledBotOwner(s, { db })))(schedule);
  assertCurrent();
  if (!owner) return [];
  const defaultOrigin = buildBotScheduledSessionOrigin(owner);
  if (!defaultOrigin) return [];

  const runSessions = await db
    .select({
      id: sessions.id,
      source: sessions.source,
      status: sessions.status,
      hiddenAt: sessions.hiddenAt,
      remoteHostId: sessions.remoteHostId,
      createdBySession: sessions.createdBySession,
    })
    .from(scheduleRuns)
    .innerJoin(sessions, eq(sessions.id, scheduleRuns.sessionId))
    .where(eq(scheduleRuns.scheduleId, schedule.id));
  assertCurrent();

  const candidateById = new Map<string, (typeof runSessions)[number]>();
  for (const row of runSessions) {
    if (
      row.source === 'scheduler' &&
      (row.status === 'active' || row.status === 'archived') &&
      row.hiddenAt === null &&
      row.remoteHostId === null
    ) {
      candidateById.set(row.id, row);
    }
  }

  if (schedule.targetSessionId && !candidateById.has(schedule.targetSessionId)) {
    const [targetRow] = await db
      .select({
        id: sessions.id,
        source: sessions.source,
        status: sessions.status,
        hiddenAt: sessions.hiddenAt,
        remoteHostId: sessions.remoteHostId,
        createdBySession: sessions.createdBySession,
      })
      .from(sessions)
      .where(eq(sessions.id, schedule.targetSessionId))
      .limit(1);
    assertCurrent();
    if (
      targetRow &&
      targetRow.source !== 'bot' &&
      (targetRow.status === 'active' || targetRow.status === 'archived') &&
      targetRow.hiddenAt === null &&
      targetRow.remoteHostId === null
    ) {
      const targetOrigin = parseSessionCreatedBy(targetRow.createdBySession ?? null);
      if (targetOrigin && !targetOrigin.botId && targetOrigin.sessionId === owner.sourceSessionId) {
        candidateById.set(targetRow.id, targetRow);
      }
    }
  }

  const reconciledIds: string[] = [];
  for (const row of candidateById.values()) {
    assertCurrent();
    const existingOrigin = parseSessionCreatedBy(row.createdBySession ?? null);
    if (existingOrigin?.botId) {
      if (existingOrigin.botId === owner.botId) {
        await recordBotScheduledSessionResponsibility(owner.botId, row.id, {
          userDataRoot,
          assertCurrent,
          onChanged: ports.onBotResponsibilityChanged,
        });
      }
      continue;
    }

    let nextOrigin: SessionCreatedBy | null = null;
    if (row.source === 'scheduler' && existingOrigin === null) {
      nextOrigin = defaultOrigin;
    } else if (existingOrigin && existingOrigin.sessionId === owner.sourceSessionId) {
      nextOrigin = buildSessionCreatedBy({
        ...existingOrigin,
        botId: owner.botId,
        botName: owner.botName,
      });
    }
    if (!nextOrigin) continue;

    const serialized = serializeSessionCreatedBy(nextOrigin);
    await db
      .update(sessions)
      .set({ createdBySession: serialized })
      .where(
        and(
          eq(sessions.id, row.id),
          row.createdBySession === null ? isNull(sessions.createdBySession) : eq(sessions.createdBySession, row.createdBySession),
        ),
      )
      .run();
    assertCurrent();

    const [verified] = await db
      .select({ createdBySession: sessions.createdBySession })
      .from(sessions)
      .where(eq(sessions.id, row.id))
      .limit(1);
    assertCurrent();
    const verifiedOrigin = parseSessionCreatedBy(verified?.createdBySession ?? null);
    if (verifiedOrigin?.botId !== owner.botId) continue;

    ports.broadcastSessionPatched(row.id, { createdBySession: verifiedOrigin });
    await recordBotScheduledSessionResponsibility(owner.botId, row.id, {
      userDataRoot,
      assertCurrent,
      onChanged: ports.onBotResponsibilityChanged,
    });
    reconciledIds.push(row.id);
  }
  return reconciledIds;
}

export async function reconcileAllBotScheduledSessions(
  schedulesList: readonly Pick<Schedule, 'id' | 'workingDir' | 'workspaceKind' | 'targetSessionId'>[],
  ports: ReconcileBotScheduledSessionsPorts & {
    listStoredOwners?: () => ScheduledBotOwnerRecord[];
  },
): Promise<string[]> {
  const storedIds = new Set((ports.listStoredOwners ?? listScheduledBotOwners)().map((entry) => entry.scheduleId));
  const candidates = schedulesList.filter(
    (schedule) =>
      storedIds.has(schedule.id) ||
      (schedule.workspaceKind !== 'dialogue' && teammateFolderOfProjectPath(schedule.workingDir) !== null),
  );
  const reconciled: string[] = [];
  for (const schedule of candidates) {
    try {
      const ids = await reconcileBotScheduledSessionsForSchedule(schedule, ports);
      reconciled.push(...ids);
    } catch (error) {
      ports.logger?.warn?.('[scheduler-host] bot scheduled session reconcile failed (non-fatal)', {
        scheduleId: schedule.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return reconciled;
}
