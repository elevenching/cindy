import { and, eq, isNotNull, isNull, like, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { getDbClient } from '../localDb/client/current.js';
import { botDelegations, botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import { BUDDY_ACTIVITY_CHECKPOINT_PREFIX, BUDDY_ACTIVITY_ROW_PREFIX } from '../../shared/buddyActivity.js';
import type { BotTaskCoordination } from '../../shared/botTaskCoordination.js';

/** Same-owner DB joins, not the caller's source labels, prove the delegation. */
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

/** Confirms a checkpoint against the recipient, execution and durable activity. */
export async function readBuddyActivityCheckpoint(
  db: ReturnType<typeof getDbClient>['drizzle'],
  targetSessionId: string,
  clientId: string,
  receipt: BotTaskCoordination,
): Promise<'covered' | 'ready' | 'recipient-changed' | undefined> {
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
    checkpoint?: { sessionId?: string; settled?: boolean; routeBlocked?: boolean };
    duplex?: { rootId?: string };
    assignmentInputId?: string;
    assignmentSenderId?: string;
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
  if (currentExecution && originalRecipient === targetSessionId && (context.checkpoint?.routeBlocked
    || (row.canonicalSessionId && row.canonicalSessionId !== targetSessionId))) return 'recipient-changed';

  const canonical = row.canonicalSessionId === targetSessionId && row.botStatus === 'active'
    && row.recipientRole === 'canonical' && row.recipientArchivedAt === null
    && row.recipientSource === 'bot' && row.recipientStatus === 'active'
    && row.recipientRemoteHostId === null && row.recipientAgentDeviceId === null;
  if (!canonical) return;
  // This synthetic input was queued by an earlier client. The durable review
  // now belongs to the isolated Agent Bot activity.
  if (context.duplex?.rootId && row.parentSessionId === targetSessionId
    && originalRecipient === targetSessionId) return 'covered';
  if (row.status === 'completed' && row.deliveredAt !== null && context.phase === 'completed'
    && context.publication?.sessionId === targetSessionId
    && context.publication.sourceRevision === row.revision - 1
    && receipt.runSequence <= context.publication.sourceRevision) return 'covered';

  // An owner turn can take over the quiet checkpoint and still end without a
  // final reply. Settle that exact internal input; the activity remains reviewing.
  if (currentExecution && context.phase === 'reviewing' && context.checkpoint?.settled
    && context.checkpoint.sessionId === targetSessionId && context.currentReply?.sessionId === targetSessionId
    && context.currentReply.sourceRevision === receipt.runSequence) return 'covered';

  // A durable continuation from this recipient supersedes only the checkpoint
  // whose revision the host embedded in that accepted continuation's ID.
  if (row.revision > receipt.runSequence && row.executionStatus === 'active'
    && ['running', 'waiting', 'failed'].includes(row.status)
    && context.assignmentSenderId === targetSessionId
    && context.assignmentInputId === `buddy-activity:continue:${id}:${receipt.runSequence}`) return 'covered';
  // Older rows did not pin the recipient in context. Preserve their prior
  // same-bot canonical check while using the explicit pin on existing new rows.
  if (currentExecution && (!context.checkpoint || (context.checkpoint.sessionId === targetSessionId
    && !context.checkpoint.settled))) return 'ready';
}
