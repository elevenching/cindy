import { and, eq, isNotNull, isNull, like, or, sql } from 'drizzle-orm';
import type { BuddyActivityCommand } from '@cindy/mcps';
import { alias } from 'drizzle-orm/sqlite-core';
import { getDbClient } from '../localDb/client/current.js';
import { botDelegations, botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import { BUDDY_ACTIVITY_CHECKPOINT_PREFIX, BUDDY_ACTIVITY_ROW_PREFIX } from '../../shared/buddyActivity.js';
import { agentBotActivityRouteKey } from '../../shared/botDmThread.js';
import { readAgentBotActivityRoot } from './agentBotLedger.js';
import { readAgentBotArchiveTime } from './agentBotActivityInbox.js';
import { isCloseoutContinuationActive } from './agentBotCloseoutContinuation.js';
import type { BotTaskCoordination } from '../../shared/botTaskCoordination.js';

export async function readBotTaskCoordination(
  senderSessionId: string, targetSessionId: string,
): Promise<BotTaskCoordination | null> {
  const [row] = await getDbClient().drizzle.select({
    delegationId: botDelegations.id, runSequence: botDelegations.runSequence,
  }).from(botDelegations)
    .innerJoin(botProfiles, eq(botProfiles.id, botDelegations.requestingBotId))
    .innerJoin(botSessionLinks, and(eq(botSessionLinks.botId, botProfiles.id), eq(botSessionLinks.sessionId, targetSessionId)))
    .innerJoin(sessions, eq(sessions.id, botDelegations.childSessionId))
    .where(and(eq(botDelegations.childSessionId, senderSessionId),
      or(eq(botDelegations.parentSessionId, targetSessionId), like(botDelegations.id, BUDDY_ACTIVITY_ROW_PREFIX + '%')),
      eq(botProfiles.canonicalSessionId, targetSessionId), eq(botProfiles.status, 'active'),
      eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt),
      eq(sessions.status, 'active'))).limit(1);
  return row ? { ...row, senderSessionId } : null;
}

export class BotTaskCoordinationChangedError extends Error {
  constructor() {
    super('The task coordination recipient or execution has changed; delivery was not accepted.');
    this.name = 'BotTaskCoordinationChangedError';
  }
}

export async function assertBotTaskCoordination(
  targetSessionId: string, receipt: BotTaskCoordination,
  read = readBotTaskCoordination,
): Promise<void> {
  const current = await read(receipt.senderSessionId, targetSessionId);
  if (!current || current.delegationId !== receipt.delegationId || current.runSequence !== receipt.runSequence) {
    throw new BotTaskCoordinationChangedError();
  }
}

type CheckpointDb = ReturnType<typeof getDbClient>['drizzle'];

export async function readBuddyActivityCheckpoint(
  db: CheckpointDb, targetSessionId: string, clientId: string, receipt: BotTaskCoordination,
  hostCloseoutRoot?: string,
) {
  const state = await checkpointState(db, targetSessionId, clientId, receipt, hostCloseoutRoot);
  return state === 'continued' ? 'covered' as const : state;
}

export async function canUseActivityCheckpoint(
  db: CheckpointDb, targetSessionId: string, clientId: string, receipt: BotTaskCoordination, command: BuddyActivityCommand,
) {
  const state = await checkpointState(db, targetSessionId, clientId, receipt);
  return state === 'ready' || (state === 'continued' && command.action === 'post' && command.message_kind === 'progress');
}

async function checkpointState(
  db: ReturnType<typeof getDbClient>['drizzle'],
  targetSessionId: string,
  clientId: string,
  receipt: BotTaskCoordination,
  hostCloseoutRoot?: string,
): Promise<'continued' | 'covered' | 'ready' | 'recipient-changed' | undefined> {
  if (!receipt.delegationId.startsWith(BUDDY_ACTIVITY_ROW_PREFIX)
    || !Number.isSafeInteger(receipt.runSequence) || receipt.runSequence < 1) return;
  const id = receipt.delegationId.slice(BUDDY_ACTIVITY_ROW_PREFIX.length);
  if (clientId !== `${BUDDY_ACTIVITY_CHECKPOINT_PREFIX}${id}:${receipt.runSequence}`) return;

  const recipient = alias(sessions, 'checkpoint_recipient');
  const executionId = sql`coalesce(${botDelegations.childSessionId},
    json_extract(CASE WHEN json_valid(${botDelegations.contextRefsJson}) THEN ${botDelegations.contextRefsJson} END,
      '$.followUp.executionSessionId'))`;
  const [row] = await db.select({
    revision: botDelegations.runSequence,
    context: botDelegations.contextRefsJson,
    status: botDelegations.status,
    deliveredAt: botDelegations.completionDeliveredAt,
    parentSessionId: botDelegations.parentSessionId,
    executionStatus: sessions.status,
    canonicalSessionId: botProfiles.canonicalSessionId,
    botStatus: botProfiles.status,
    recipientRole: botSessionLinks.role,
    recipientRoute: botSessionLinks.routeKey,
    recipientArchivedAt: botSessionLinks.archivedAt,
    recipientSource: recipient.source,
    recipientStatus: recipient.status,
    recipientRemoteHostId: recipient.remoteHostId,
    recipientAgentDeviceId: recipient.agentDeviceId,
  }).from(botDelegations)
    .innerJoin(botProfiles, eq(botProfiles.id, botDelegations.requestingBotId))
    .leftJoin(botSessionLinks, and(eq(botSessionLinks.botId, botProfiles.id), eq(botSessionLinks.sessionId, targetSessionId)))
    .leftJoin(recipient, eq(recipient.id, botSessionLinks.sessionId))
    .innerJoin(sessions, eq(sessions.id, executionId))
    .where(and(eq(botDelegations.id, receipt.delegationId),
      eq(executionId, receipt.senderSessionId),
      or(eq(sessions.status, 'active'), eq(sessions.status, 'archived')),
      isNull(sessions.remoteHostId), isNull(sessions.agentDeviceId),
      isNotNull(botDelegations.acceptedAt))).limit(1);

  if (!row || row.revision < receipt.runSequence) return;
  let context: {
    version?: number;
    phase?: string;
    publication?: { sessionId?: string; sourceRevision?: number };
    currentReply?: { sessionId?: string; sourceRevision?: number };
    checkpoint?: { sessionId?: string; settled?: boolean; routeBlocked?: boolean; ready?: boolean; nativeFailure?: boolean };
    duplex?: { rootId?: string; laneSessionId?: string; direct?: boolean; activeAssignmentIds?: string[] };
    assignmentInputId?: string;
    assignmentSenderId?: string;
    coordinatedContinuations?: string[];
    cancellation?: unknown;
    continuation?: unknown;
    manualClosedAt?: number;
    closeoutContinuation?: { authorization?: { laneSessionId?: string; sourceClientId?: string }; assignmentInputId?: string };
    reportHash?: string;
    conclusion?: string;
  };
  try {
    context = JSON.parse(row.context);
  } catch {
    return;
  }
  if (context?.version !== 1) return;
  const originalRecipient = context.checkpoint?.sessionId
    ?? (row.recipientRole ? row.parentSessionId : undefined);
  const canDispatchPhase = (row.status === 'waiting' && context.phase === 'reviewing')
    || (row.status === 'failed' && context.phase === 'failed');
  const currentExecution = row.revision === receipt.runSequence && row.executionStatus === 'active' && canDispatchPhase;
  const localRecipient = row.botStatus === 'active' && row.recipientArchivedAt === null
    && row.recipientSource === 'bot' && row.recipientStatus === 'active'
    && row.recipientRemoteHostId === null && row.recipientAgentDeviceId === null;
  const canonical = localRecipient && row.canonicalSessionId === targetSessionId && row.recipientRole === 'canonical';
  if (context.duplex?.rootId) {
    const parent = row.parentSessionId;
    const directCloseoutLane = context.duplex.direct === true
      && isCloseoutContinuationActive(context)
      && context.closeoutContinuation?.authorization?.laneSessionId === targetSessionId;
    const hostCloseout = canonical && parent === targetSessionId && directCloseoutLane && hostCloseoutRoot === context.duplex.rootId;
    if (canonical && parent === targetSessionId && !hostCloseout) return 'covered';
    const pinnedLane = context.duplex.laneSessionId === targetSessionId || directCloseoutLane;
    const linkedLane = Boolean(parent && localRecipient && row.canonicalSessionId === parent
      && row.recipientRole === 'thread' && row.recipientRoute === agentBotActivityRouteKey(parent, context.duplex.rootId));
    if (!linkedLane && !hostCloseout) return pinnedLane && originalRecipient === targetSessionId && currentExecution ? 'recipient-changed' : undefined;
    if (row.revision > receipt.runSequence) {
      if (pinnedLane
        && row.executionStatus === 'active' && row.status === 'running'
        && !context.checkpoint && !context.cancellation && !context.continuation
        && context.assignmentSenderId === parent
        && context.assignmentInputId === `buddy-activity:continue:${id}:${receipt.runSequence}`
        && context.duplex.activeAssignmentIds?.at(-1) === context.assignmentInputId
        && context.coordinatedContinuations?.at(-1) === clientId) return 'continued';
      return 'covered';
    }
    const root = parent && await readAgentBotActivityRoot(db, parent, context.duplex.rootId);
    if (!root || readAgentBotArchiveTime(root.agentMeta, context.duplex.rootId) !== null || context.checkpoint?.routeBlocked)
      return 'recipient-changed';
    if (context.checkpoint?.settled) return 'covered';
    if (currentExecution && pinnedLane && originalRecipient === targetSessionId && context.checkpoint?.ready) return 'ready';
    return;
  }

  if (currentExecution && originalRecipient === targetSessionId && (context.checkpoint?.routeBlocked
    || (row.canonicalSessionId && row.canonicalSessionId !== targetSessionId))) return 'recipient-changed';
  if (!canonical) return;
  if (row.status === 'completed' && row.deliveredAt !== null && context.phase === 'completed'
    && context.publication?.sessionId === targetSessionId
    && context.publication.sourceRevision === row.revision - 1
    && receipt.runSequence <= context.publication.sourceRevision) return 'covered';

  if (currentExecution && context.phase === 'reviewing' && context.checkpoint?.settled
    && context.checkpoint.sessionId === targetSessionId && context.currentReply?.sessionId === targetSessionId
    && context.currentReply.sourceRevision === receipt.runSequence) return 'covered';

  if (row.revision > receipt.runSequence && row.executionStatus === 'active'
    && ['running', 'waiting', 'failed'].includes(row.status)
    && context.assignmentSenderId === targetSessionId
    && context.assignmentInputId === `buddy-activity:continue:${id}:${receipt.runSequence}`) return 'covered';
  if (currentExecution && (!context.checkpoint || (context.checkpoint.sessionId === targetSessionId
    && !context.checkpoint.settled))) return 'ready';
}

export async function canUseCanonicalBuddyCheckpoint(
  db: ReturnType<typeof getDbClient>['drizzle'],
  sessionId: string,
  inputId: string,
  coordination: BotTaskCoordination,
  command: BuddyActivityCommand,
): Promise<boolean> {
  return (command.action === 'read' || command.action === 'continue' || command.action === 'publish')
    && coordination.delegationId === BUDDY_ACTIVITY_ROW_PREFIX + command.activity_id
    && await readBuddyActivityCheckpoint(db, sessionId, inputId, coordination) === 'ready';
}
