import { and, eq, gt, isNotNull, isNull, like, lt, or, sql } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { botProfiles, botSessionLinks, messages, sessions } from '../localDb/schema.js';
import { parallelBuddyTargets, readParallelBuddyMeta } from '../../shared/buddyParallelDm.js';
import { agentBotActivityRouteKey } from '../../shared/botDmThread.js';
import { extractPlainText } from './agentHandoff.js';
import { agentBotAttachmentSummary } from './agentBotAttachments.js';
import { agentBotEvidenceTurnId } from './agentBotLedger.js';

export const startupTargetKey = (inputId: string, rootId: string) => JSON.stringify([inputId, rootId]);

export async function collectAgentBotStartupWork(
  owner: { db: DbClient['drizzle']; assertCurrent(): void },
  bootAt: number,
  awaitingAnswer: ReadonlyMap<string, string>,
  { reconcile, hasAnswer, isShadowed }: {
    reconcile(parent: string, rootId: string, inputId: string): Promise<void>;
    hasAnswer(lane: string, clientId: string): Promise<boolean>;
    isShadowed(botId: string): boolean;
  },
) {
  const raw = sql`case when json_valid(${messages.agentMeta}) then ${messages.agentMeta} end`;
  const sourceInputs = await owner.db.select({
    id: messages.clientId, parent: messages.sessionId, content: messages.content,
    meta: messages.agentMeta, createdAt: messages.createdAt, botId: botProfiles.id,
  }).from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.canonicalSessionId, sessions.id))
    .where(and(eq(messages.role, 'user'), isNotNull(messages.clientId), isNull(messages.rewindAt),
      eq(sessions.status, 'active'), eq(botProfiles.status, 'active'), lt(messages.createdAt, bootAt),
      or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
      sql`json_extract(${raw}, '$.buddyParallel.surface') = 'agent-duplex'
        and json_extract(${raw}, '$.buddyParallel.state') in ('accepted', 'running')`));
  const lanes = await owner.db.select({ id: sessions.id, route: botSessionLinks.routeKey, title: sessions.title })
    .from(sessions).innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(and(eq(sessions.status, 'active'), eq(botSessionLinks.role, 'thread'),
      isNull(botSessionLinks.archivedAt), like(botSessionLinks.routeKey, 'agent-bot-activity:%')));
  owner.assertCurrent();
  const laneByRoute = new Map(lanes.map(lane => [lane.route, lane]));
  const laneIds = new Set(lanes.map(lane => lane.id));
  const activityTitles = new Map<string, string>();
  const finished = new Map<string, Map<string, { inputId: string; resume: boolean }>>();
  const pending = new Map<string, {
    parent: string; title: string; createdAt: number; laneId?: string;
    inputs: { id: string; rootId: string }[];
  }>();
  for (const input of sourceInputs) {
    const meta = readParallelBuddyMeta(input.meta);
    if (!meta || !input.id || isShadowed(input.botId)) continue;
    for (const target of parallelBuddyTargets(meta)) {
      if (target.state !== 'running' && target.state !== 'accepted') continue;
      if (target.delegated) {
        await reconcile(input.parent, target.rootId, input.id);
        continue;
      }
      const id = agentBotActivityRouteKey(input.parent, target.rootId);
      const lane = laneByRoute.get(id);
      if (lane && awaitingAnswer.has(lane.id)) continue;
      const title = lane?.title || target.new?.goal || target.part ||
        (extractPlainText(input.content) || agentBotAttachmentSummary(input.content)).replace(/\s+/g, ' ').trim().slice(0, 120);
      const [published] = await owner.db.select({ id: messages.id }).from(messages)
        .innerJoin(sessions, eq(sessions.id, messages.sessionId))
        .where(and(eq(messages.sessionId, input.parent), eq(messages.role, 'assistant'), isNull(messages.rewindAt),
          or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
          sql`json_extract(${raw}, '$.buddyParallel.surface') = 'agent-duplex'
            and json_extract(${raw}, '$.buddyParallel.rootId') = ${target.rootId}
            and json_extract(${raw}, '$.turnCompleted') = 1
            and coalesce(json_extract(${raw}, '$.buddyParallel.messageKind'), 'delivery') = 'delivery'
            and exists (select 1 from json_each(${raw}, '$.buddyParallel.inputIds') ids where ids.value = ${input.id})`))
        .limit(1);
      const answer = !published && !target.intent && lane && await hasAnswer(lane.id,
        meta.receipt ? agentBotEvidenceTurnId(target.rootId, input.id, 'review')
          : target.startupContinuationId ?? 'agent-bot-activity-input:' + input.id);
      owner.assertCurrent();
      if (published || answer) {
        const completed = finished.get(input.parent) ?? new Map();
        completed.set(startupTargetKey(input.id, target.rootId), { inputId: input.id, resume: false });
        finished.set(input.parent, completed);
        continue;
      }
      const group = pending.get(id) ?? { parent: input.parent, title, laneId: lane?.id,
        createdAt: input.createdAt, inputs: [] };
      group.inputs.push({ id: input.id, rootId: target.rootId });
      pending.set(id, group);
      activityTitles.set(id, group.title);
    }
  }
  return { laneByRoute, laneIds, activityTitles, pending, finished };
}
