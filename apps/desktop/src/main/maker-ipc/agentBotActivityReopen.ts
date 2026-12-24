import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { parallelBuddyTarget } from '../../shared/buddyParallelDm.js';
import { botDelegations, messages } from '../localDb/schema.js';
import {
  duplexMetaJson, patchAgentBotTarget, readAgentBotActivityRoot, updateAgentBotInput,
} from './agentBotLedger.js';
import { readAgentBotGoalLoop, writeAgentBotGoalLoop } from './agentBotGoalLoop.js';

interface ReopenOwner {
  db: DbClient['drizzle'];
  client: DbClient;
  assertCurrent(): void;
}

export interface ReopenedAgentBotGoal {
  parent: string;
  rootId: string;
}

function metadataPath(rootId: string, key: 'agentBotArchivedAt' | 'agentBotRestoredAt' | 'agentBotCloseout' | 'agentBotLifecycle') {
  return /^activity-[a-f0-9]{40}$/.test(rootId) ? `$.${key}ByRoot."${rootId}"` : '$.' + key;
}

export function isDirectGoalInput(input?: {
  origin?: { kind?: string };
  sourceOrigin?: { kind?: string };
  sourcePlugin?: unknown;
  persistUserMessage?: {
    origin?: { kind?: string };
    autoResume?: boolean;
    automaticReplaySourceClientId?: string;
    sourcePlugin?: unknown;
  };
}): boolean {
  const message = input?.persistUserMessage;
  if (message?.autoResume || message?.automaticReplaySourceClientId || input?.sourcePlugin || message?.sourcePlugin) return false;
  return [input?.origin, input?.sourceOrigin, message?.origin]
    .every(origin => !origin || origin.kind === 'user' || origin.kind === 'desktop');
}

function reopenContext(context: Record<string, unknown>) {
  const {
    manualClosedAt: _manualClosedAt, publication: _publication, continuation: _continuation, checkpoint: _checkpoint, heldTerminal: _heldTerminal,
    currentReply: _currentReply, directHeld: _directHeld, reportHash: _reportHash,
    conclusion: _conclusion, evidence: _evidence, finishedReportAt: _finishedReportAt,
    verificationAssignmentId: _verificationAssignmentId, closeoutContinuation: _closeoutContinuation,
    missingReceipt: _missingReceipt, startupPaused: _startupPaused, decisionAnswer: _decisionAnswer,
    dismissedDecisionInputId: _dismissedDecisionInputId, workerWait: _workerWait,
    ...rest
  } = context;
  return { ...rest, phase: 'working' };
}

export async function reopenAgentBotGoalsForDirectInput(owner: ReopenOwner, executionSessionId: string): Promise<ReopenedAgentBotGoal[]> {
  owner.assertCurrent();
  const rows = await owner.client.query<{
    id: string; parentSessionId: string | null; contextRefsJson: string | null;
    status: string; runSequence: number; completionDeliveredAt: number | null;
  }>(
    `SELECT b.id, b.parent_session_id AS parentSessionId, b.context_refs_json AS contextRefsJson,
      b.status, b.run_sequence AS runSequence, b.completion_delivered_at AS completionDeliveredAt
     FROM bot_delegations b
     WHERE coalesce(b.child_session_id, json_extract(
       CASE WHEN json_valid(b.context_refs_json) THEN b.context_refs_json END, '$.followUp.executionSessionId')) = ?
       AND json_extract(CASE WHEN json_valid(b.context_refs_json) THEN b.context_refs_json END,
         '$.duplex.rootId') IS NOT NULL`,
    [executionSessionId],
  );
  owner.assertCurrent();
  const reopened: ReopenedAgentBotGoal[] = [];
  for (const row of rows) {
    const parent = row.parentSessionId;
    if (!parent) continue;
    let context: Record<string, unknown>;
    try {
      context = JSON.parse(row.contextRefsJson ?? '{}') as Record<string, unknown>;
    } catch {
      continue;
    }
    const duplex = context.duplex && typeof context.duplex === 'object'
      ? context.duplex as { rootId?: unknown } : undefined;
    const rootId = typeof duplex?.rootId === 'string' ? duplex.rootId : undefined;
    if (!rootId || context.cancellation || context.closeoutContinuation || context.continuation) continue;
    const root = await readAgentBotActivityRoot(owner.db, parent, rootId);
    owner.assertCurrent();
    if (!root) continue;
    const activeDelegation = !context.manualClosedAt && row.status === 'running' && ['working', 'verifying', 'retrying'].includes(String(context.phase));
    const targetRunning = root.target.state === 'running' || root.target.state === 'accepted';
    if (activeDelegation && targetRunning) continue;
    const now = Date.now();
    const nextContext = reopenContext(context);
    if (!activeDelegation) {
      const [updated] = await drizzleForWrite(owner.client, owner.assertCurrent).update(botDelegations)
        .set({
          status: 'running', runSequence: row.runSequence + 1, completionDeliveredAt: null, completedAt: null,
          updatedAt: now, contextRefsJson: JSON.stringify(nextContext),
        })
        .where(and(eq(botDelegations.id, row.id), eq(botDelegations.runSequence, row.runSequence),
          eq(botDelegations.contextRefsJson, row.contextRefsJson ?? '')))
        .returning({ id: botDelegations.id });
      owner.assertCurrent();
      if (!updated) continue;
    }
    const running = await updateAgentBotInput(owner, parent, root.clientId,
      meta => patchAgentBotTarget(meta, rootId, { state: 'running' }));
    owner.assertCurrent();
    if (!running) continue;
    const [latest] = await owner.db.select({ meta: messages.agentMeta }).from(messages)
      .where(and(eq(messages.sessionId, parent), eq(messages.clientId, root.clientId),
        eq(messages.role, 'user'), isNull(messages.rewindAt))).limit(1);
    owner.assertCurrent();
    if (latest?.meta) {
      await drizzleForWrite(owner.client, owner.assertCurrent).update(messages)
        .set({ agentMeta: sql`json_remove(${duplexMetaJson}, ${metadataPath(rootId, 'agentBotArchivedAt')},
          ${metadataPath(rootId, 'agentBotRestoredAt')}, ${metadataPath(rootId, 'agentBotCloseout')},
          ${metadataPath(rootId, 'agentBotLifecycle')})` })
        .where(and(eq(messages.sessionId, parent), eq(messages.clientId, root.clientId),
          eq(messages.role, 'user'), isNull(messages.rewindAt), eq(messages.agentMeta, latest.meta)));
      owner.assertCurrent();
    }
    const loop = await readAgentBotGoalLoop(owner, parent, rootId);
    if (loop && loop.state !== 'cancelled') {
      await writeAgentBotGoalLoop(owner, parent, rootId, {
        ...loop,
        state: 'waiting_delivery',
        updatedAt: now,
        progress: {
          ...loop.progress,
          phase: 'awaiting_delivery',
          attempts: 0,
          closeoutAttempts: 0,
          retryAttempts: 0,
          reservedRetry: undefined,
          decision: undefined,
          decisionKey: undefined,
          decisionEventKey: undefined,
          blockers: undefined,
          summary: undefined,
          reply: undefined,
          failureCount: undefined,
          lastError: undefined,
          updatedAt: now,
        },
      });
      owner.assertCurrent();
    }
    reopened.push({ parent, rootId });
  }
  return reopened;
}

export async function settleReportedGoalRoot(owner: ReopenOwner, parent: string, rootId: string, source: string) {
  const root = await readAgentBotActivityRoot(owner.db, parent, rootId);
  if (!root || root.clientId === source || root.target.state !== 'running' || root.target.pendingControl
    || root.target.intent || root.target.followUp?.state === 'paused' || root.target.followUp?.state === 'unconfirmed') return false;
  const [current] = await owner.db.select({ at: messages.createdAt }).from(messages)
    .where(and(eq(messages.sessionId, parent), eq(messages.role, 'user'), eq(messages.clientId, source),
      isNull(messages.rewindAt))).limit(1);
  if (!current || current.at <= root.createdAt) return false;
  const [report] = await owner.db.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.sessionId, parent), eq(messages.role, 'assistant'), isNull(messages.rewindAt),
      lt(messages.createdAt, current.at), sql`${messages.clientId} like 'buddy-activity:result:%'
        and json_extract(${duplexMetaJson}, '$.turnCompleted') = 1
        and json_extract(${duplexMetaJson}, '$.buddyParallel.rootId') = ${rootId}
        and exists(select 1 from json_each(${duplexMetaJson}, '$.buddyParallel.inputIds') where value = ${root.clientId})`)).limit(1);
  owner.assertCurrent();
  if (!report) return false;
  return updateAgentBotInput(owner, parent, root.clientId, meta => {
    const target = parallelBuddyTarget(meta, rootId);
    if (target?.state !== 'running' || target.pendingControl || target.intent || target.followUp?.state === 'paused'
      || target.followUp?.state === 'unconfirmed') return;
    return patchAgentBotTarget(meta, rootId, { state: 'completed', delegated: undefined, afterDeliveryPending: undefined });
  });
}
