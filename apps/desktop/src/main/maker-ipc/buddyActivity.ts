import { createHash } from 'node:crypto';
import { and, desc, eq, isNull, like } from 'drizzle-orm';
import type { BuddyActivityCommand } from '@cindy/mcps';
import { t } from '../i18n.desktop.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { botDelegations, botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import { BUDDY_ACTIVITY_CHECKPOINT_PREFIX, type BuddyActivityPhase, type BuddyActivityView } from '../../shared/buddyActivity.js';
import { workbenchTaskReferenceFromHref } from '../../shared/buildrWorkbenchReference.js';
import { buildDeepLink } from '../../shared/deepLinkSchemes.js';
import type { BotTaskCoordination } from '../../shared/botTaskCoordination.js';

export const BUDDY_ACTIVITY_ROW_PREFIX = 'activity:';
const activityRows = like(botDelegations.id, BUDDY_ACTIVITY_ROW_PREFIX + '%');

type Row = typeof botDelegations.$inferSelect;
type Db = DbClient['drizzle'];
type StoredPhase = Exclude<BuddyActivityPhase, 'waiting'>;
type Dispatch = Extract<BuddyActivityCommand, { action: 'dispatch' }>;
type Report = Extract<BuddyActivityCommand, { action: 'report' }>;

interface ActivityContext {
  version: 1;
  kind: Dispatch['kind'];
  requestHash: string;
  phase: StoredPhase;
  workbenchUrl?: string;
  reportHash?: string;
  conclusion?: string;
  evidence?: string;
  publication?: { sessionId: string; text: string; sourceRevision: number };
}

const fail = (errorCode: string, message: string) => ({ ok: false as const, errorCode, message });
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function activityId(botId: string, inputId: string, key: string): string {
  const hex = hash([botId, inputId, key]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function readContext(row: Row): ActivityContext {
  const context = JSON.parse(row.contextRefsJson) as ActivityContext;
  if (context.version !== 1) throw new Error('Unsupported buddy activity version');
  return context;
}

function toView(row: Row, pending: (sessionId: string) => boolean): BuddyActivityView {
  const ctx = readContext(row);
  return {
    id: row.id.slice(BUDDY_ACTIVITY_ROW_PREFIX.length),
    title: row.objective,
    phase: row.childSessionId && ctx.phase !== 'completed' && pending(row.childSessionId) ? 'waiting' : ctx.phase,
    progress: row.resultSummary,
    sessionId: row.childSessionId,
    workbenchUrl: ctx.workbenchUrl ?? null,
    revision: row.runSequence,
  };
}

async function getCanonical(db: Db, sessionId: string) {
  const [owner] = await db.select({ botId: botSessionLinks.botId }).from(botSessionLinks)
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(eq(botSessionLinks.sessionId, sessionId), eq(botProfiles.canonicalSessionId, sessionId),
      eq(botProfiles.status, 'active'), eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt),
      eq(sessions.source, 'bot'), eq(sessions.status, 'active'), isNull(sessions.remoteHostId), isNull(sessions.agentDeviceId))).limit(1);
  return owner;
}

async function childActivity(db: Db, sessionId: string) {
  const [row] = await db.select().from(botDelegations).where(and(activityRows, eq(botDelegations.childSessionId, sessionId))).limit(1);
  return row;
}

async function canonicalForBot(db: Db, botId: string): Promise<string | null> {
  const [profile] = await db.select({ sessionId: botProfiles.canonicalSessionId }).from(botProfiles)
    .where(eq(botProfiles.id, botId)).limit(1);
  return profile?.sessionId && (await getCanonical(db, profile.sessionId))?.botId === botId ? profile.sessionId : null;
}

export async function listBuddyActivities(db: Db, sessionId: string, pending: (sessionId: string) => boolean) {
  const owner = await getCanonical(db, sessionId);
  if (!owner) return fail('NOT_A_BUDDY_CHAT', 'A local buddy’s private chat is required.');
  const rows = await db.select().from(botDelegations)
    .where(and(activityRows, eq(botDelegations.requestingBotId, owner.botId)))
    .orderBy(desc(botDelegations.updatedAt), desc(botDelegations.id)).limit(100);
  return { ok: true as const, activities: rows.map(row => toView(row, pending)) };
}

/** Route only tracked children addressing their own buddy's private chat. Ordinary handoff stays intact. */
export async function isBuddyActivityReturn(db: Db, childId: string, targetId: string): Promise<boolean> {
  const activity = await childActivity(db, childId);
  if (!activity) return false;
  if (activity.parentSessionId === targetId) return true;
  const [link] = await db.select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
    .from(botSessionLinks).where(eq(botSessionLinks.sessionId, targetId)).limit(1);
  return link?.botId === activity.requestingBotId && (link.role === 'canonical' || link.role === 'history');
}

type SendResult = { ok: true; targetSessionId: string } | { ok: false; errorCode: string; message: string };
interface Ports {
  db: Db;
  assertCurrent(): void;
  notify(botId: string): void;
  notifyBinding?(botId: string): void;
  pending(sessionId: string): boolean;
  dispatch(input: Dispatch, executionId: string, message: string, bind: (sessionId: string) => Promise<void>): Promise<SendResult>;
  send(input: { sessionId: string; message: string; clientId: string; coordination?: BotTaskCoordination }): Promise<SendResult>;
  publish(sessionId: string, clientId: string, message: string, stillNeeded?: () => boolean): Promise<void>;
}

interface Caller {
  sessionId: string;
  /** Provided only for accepted owner-authored input (or a recovered retry of that input). */
  requestId?: string;
  coordination?: BotTaskCoordination;
}

const statusByPhase = {
  queued: 'queued', working: 'running', verifying: 'running', retrying: 'running',
  reviewing: 'waiting', failed: 'failed', completed: 'completed',
} as const satisfies Record<StoredPhase, Row['status']>;

/** Uses the existing delegation relationship without creating a second execution queue or replay system. */
export function createBuddyActivityService() {
  const inFlight = new Map<string, Promise<void>>();

  async function exclusive<T>(id: string, execute: () => Promise<T>) {
    if (inFlight.has(id)) return fail('ACTIVITY_BUSY', 'An activity action is in progress. Read it before retrying.');
    let settle!: () => void;
    inFlight.set(id, new Promise<void>(resolve => { settle = resolve; }));
    try { return await execute(); }
    finally {
      inFlight.delete(id);
      settle();
    }
  }

  async function run(caller: Caller, command: BuddyActivityCommand, ports: Ports) {
    const db = ports.db;
    ports.assertCurrent();
    const owner = await getCanonical(db, caller.sessionId);
    const child = owner ? null : await childActivity(db, caller.sessionId);
    ports.assertCurrent();
    const byId = async (id: string) => {
      const [row] = await db.select().from(botDelegations).where(eq(botDelegations.id, BUDDY_ACTIVITY_ROW_PREFIX + id)).limit(1);
      return row;
    };
    const result = (row: Row) => {
      const { kind, conclusion, evidence } = readContext(row);
      return { ok: true as const, activity: { ...toView(row, ports.pending), kind, conclusion, evidence } };
    };
    const update = async (row: Row, changes: Partial<Row>) => {
      ports.assertCurrent();
      const [current] = await db.update(botDelegations).set({ ...changes, updatedAt: Date.now() })
        .where(and(eq(botDelegations.id, row.id), eq(botDelegations.runSequence, row.runSequence)))
        .returning();
      if (!current) throw new Error('Activity changed before update');
      ports.notify(row.requestingBotId);
      return current;
    };
    const move = (row: Row, ctx: ActivityContext, phase: StoredPhase, progress = row.resultSummary) =>
      update(row, {
        status: statusByPhase[phase], contextRefsJson: JSON.stringify({ ...ctx, phase }),
        runSequence: row.runSequence + 1, resultSummary: progress,
        ...(phase === 'completed' ? { completedAt: Date.now() } : {}),
      });

    if (command.action === 'read') {
      if (!command.activity_id && owner) return listBuddyActivities(db, caller.sessionId, ports.pending);
      const id = command.activity_id ?? child?.id.slice(BUDDY_ACTIVITY_ROW_PREFIX.length);
      if (!id || (!owner && child?.id !== BUDDY_ACTIVITY_ROW_PREFIX + id))
        return fail('NOT_FOUND', 'Activity not found for this session.');
      // The ordinary queue can start the next turn before its receipt returns.
      // Give that turn the committed revision even when it starts immediately.
      await inFlight.get(id);
      const row = await byId(id);
      ports.assertCurrent();
      return row && (row.childSessionId === caller.sessionId || row.requestingBotId === owner?.botId)
        ? result(row) : fail('NOT_FOUND', 'Activity not found for this session.');
    }

    if (command.action === 'dispatch') {
      if (!owner || !caller.requestId) return fail('PERMISSION_DENIED', 'The buddy needs an active request from the owner.');
      if (command.kind === 'query' && (command.workbench_url || command.project_path || command.working_dir)) {
        return fail('INVALID_ARGS', 'A short query uses a standalone session without a workbench or project link.');
      }
      if (command.workbench_url && !workbenchTaskReferenceFromHref(command.workbench_url)) {
        return fail('INVALID_ARGS', 'Use the exact Buildr workbench URL supplied by its task link.');
      }
      const id = activityId(owner.botId, caller.requestId, command.key);
      const inputHash = hash(command);
      return exclusive(id, async () => {
        let row = await byId(id);
        if (row && readContext(row).requestHash !== inputHash)
          return fail('CONFLICT', 'This request key already has an activity. Use read to reconcile it.');
        if (row?.acceptedAt) return result(row);
        if (row?.childSessionId) return { ...fail('DELIVERY_UNCONFIRMED', 'The recorded execution session already exists. Continue it explicitly.'), activity: toView(row, ports.pending) };
        if (!row) {
          ports.assertCurrent();
          const ctx: ActivityContext = {
            version: 1, kind: command.kind, requestHash: inputHash, phase: 'queued',
            ...(command.workbench_url ? { workbenchUrl: command.workbench_url } : {}),
          };
          const [created] = await db.insert(botDelegations).values({
            id: BUDDY_ACTIVITY_ROW_PREFIX + id, requestingBotId: owner.botId, parentSessionId: caller.sessionId,
            objective: command.title.replace(/\s+/g, ' '), contextRefsJson: JSON.stringify(ctx), status: 'queued',
            createdAt: Date.now(), updatedAt: Date.now(),
          }).returning();
          row = created;
          ports.notify(owner.botId);
        }
        if (!row) throw new Error('Could not reserve a buddy activity');
        const dispatchRow = row;
        const bind = async (executionId: string) => {
          if (executionId !== id) throw new Error('Unexpected activity execution session');
          await update(dispatchRow, { childSessionId: executionId });
          ports.notifyBinding?.(owner.botId);
        };
        const request = command.message + '\n\n'
          + `[Buddy activity ${id}] Use cindy_helper buddy_activity read and report for this assignment. `
          + 'Keep routine progress and verification here. Fix recoverable failures within the owner’s authorization. '
          + 'If the buddy must decide the next technical step, report failed with the concrete evidence and wait. '
          + 'Use a native question or permission request only for an actual owner decision. Do not send raw reports back to the chat. '
          + (command.kind === 'project'
            ? 'Report verifying before the check. After it passes, report completed with a conclusion and the evidence for buddy review.'
            : 'Report completed with the answer. This query must not create or update a Buildr workbench task.');
        const sent = await ports.dispatch(command, id, request, bind);
        const current = await byId(id);
        if (!current) throw new Error('Activity disappeared during dispatch');
        if (!sent.ok) {
          if (current.runSequence !== dispatchRow.runSequence) return result(current);
          return { ...sent, activity: toView(await move(current, readContext(current), 'failed', t('bots.activity.dispatchFailed')), ports.pending) };
        }
        if (sent.targetSessionId !== id || current.childSessionId !== id) throw new Error('Activity dispatch could not be reconciled');
        const accepted = await update(current, { acceptedAt: Date.now() });
        return result(accepted.runSequence === dispatchRow.runSequence ? await move(accepted, readContext(accepted), 'working') : accepted);
      });
    }

    return exclusive(command.activity_id, async () => {
      const row = await byId(command.activity_id);
      if (!row || !row.childSessionId) return fail('NOT_FOUND', 'Execution session unavailable.');
      const ctx = readContext(row);
      const sameOwner = owner?.botId === row.requestingBotId;
      const checkpoint = caller.coordination;
      const ownCheckpoint = sameOwner && checkpoint?.delegationId === row.id
        && checkpoint.senderSessionId === row.childSessionId;
      const canSupervise = sameOwner && (caller.requestId || (ownCheckpoint && checkpoint.runSequence === row.runSequence));
      const isExecution = row.childSessionId === caller.sessionId && child?.id === row.id;

      const sendCheckpoint = async (current: Row) => {
        const context = readContext(current);
        // An automatic recovery cannot target a different buddy or a changed work revision.
        const target = await canonicalForBot(db, current.requestingBotId);
        if (!target || !current.childSessionId) return fail('NOT_FOUND', 'The buddy’s current private chat is unavailable.');
        const view = toView(current, ports.pending);
        const message = context.phase === 'failed'
          ? `Buddy activity ${view.id} needs a technical decision. Read it for evidence. If the original scope permits a fix, use buddy_activity continue at this revision in the original execution session. Otherwise use the native question tool if the owner must decide.`
          : `Buddy activity ${view.id} is ready for verification. Read its evidence and corroborate it with the execution session or Buildr. If sufficient, call buddy_activity publish with the exact revision and the one conclusion for the owner; otherwise continue the same execution session to obtain the missing proof.`;
        return ports.send({ sessionId: target, message, clientId: `${BUDDY_ACTIVITY_CHECKPOINT_PREFIX}${view.id}:${view.revision}`,
          coordination: { delegationId: current.id, runSequence: current.runSequence, senderSessionId: current.childSessionId } });
      };

      const deliver = async (current: Row) => {
        if (current.completionDeliveredAt) return result(current);
        const publication = readContext(current).publication;
        if (!publication) return fail('NOT_FOUND', 'No result is ready to publish.');
        await ports.publish(publication.sessionId, `buddy-activity:result:${command.activity_id}`, publication.text);
        return result(await update(current, { completionDeliveredAt: Date.now() }));
      };
      const finish = async (current: Row, context: ActivityContext, text: string, progress?: string) => {
        const sessionId = await canonicalForBot(db, current.requestingBotId);
        if (!sessionId) return fail('NOT_FOUND', 'The buddy’s current private chat is unavailable.');
        return deliver(await move(current, { ...context, publication: { sessionId, text, sourceRevision: current.runSequence } }, 'completed', progress));
      };

      if (command.action === 'continue') {
        if (!canSupervise) return fail('PERMISSION_DENIED', 'Only the buddy can continue its own activity within the current request.');
        if (row.runSequence !== command.expected_revision) return fail('STALE_ACTIVITY', 'Read the current activity before continuing.');
        if (ctx.phase !== 'failed' && ctx.phase !== 'reviewing' && ctx.phase !== 'retrying') {
          return fail('CONFLICT', 'This activity does not currently need continuation.');
        }
        const sent = await ports.send({ sessionId: row.childSessionId, message: command.message,
          clientId: `buddy-activity:continue:${command.activity_id}:${row.runSequence}` });
        return sent.ok ? result(await move(row, ctx, 'retrying')) : sent;
      }

      if (command.action === 'publish') {
        if (ctx.phase === 'completed' && ctx.publication?.text === command.conclusion
          && ctx.publication.sourceRevision === command.expected_revision
          && (canSupervise || (ownCheckpoint && checkpoint.runSequence === command.expected_revision))) return deliver(row);
        if (!canSupervise) return fail('PERMISSION_DENIED', 'Only the buddy can publish an outcome it reviewed.');
        if (row.runSequence !== command.expected_revision) return fail('STALE_ACTIVITY', 'Read the current activity before publishing.');
        if (ctx.phase !== 'reviewing' || !ctx.evidence) return fail('CONFLICT', 'The activity has no reviewable verification evidence.');
        return finish(row, ctx, command.conclusion);
      }

      if (!isExecution) return fail('PERMISSION_DENIED', 'Only the bound execution session can report this activity.');
      const reportHash = hash(command);
      if (ctx.reportHash === reportHash) {
        if (ctx.phase === 'completed') return deliver(row);
        if (ctx.phase !== 'reviewing' && ctx.phase !== 'failed') return result(row);
        const checkpointResult = await sendCheckpoint(row);
        return checkpointResult.ok ? result(row) : { ...checkpointResult, activity: toView(row, ports.pending) };
      }
      if (row.runSequence !== command.expected_revision) return fail('STALE_ACTIVITY', 'Read the current activity. Do not replay an old report at a new revision.');
      if (ctx.phase === 'completed' || ctx.phase === 'reviewing' || ctx.phase === 'failed')
        return fail('CONFLICT', 'The buddy must review or continue before the execution can report again.');
      if (command.workbench_url && (ctx.kind !== 'project' || !workbenchTaskReferenceFromHref(command.workbench_url)
        || (ctx.workbenchUrl && ctx.workbenchUrl !== command.workbench_url))) {
        return fail('INVALID_ARGS', 'Only an exact link for this project’s Buildr workbench task can be attached.');
      }
      const nextContext = { ...ctx, reportHash, conclusion: command.conclusion, evidence: command.evidence,
        workbenchUrl: command.workbench_url ?? ctx.workbenchUrl };
      const progress = command.progress.replace(/\s+/g, ' ');
      if (command.phase === 'completed') {
        if (!command.conclusion) return fail('INVALID_ARGS', 'Include the conclusion.');
        if (ctx.kind === 'query') return finish(row, nextContext, command.conclusion, progress);
        if (!canSubmitVerification(ctx, command)) return fail('CONFLICT', 'Report verifying and provide evidence of the passing check.');
      }
      const phase = command.phase === 'completed' ? 'reviewing' : command.phase;
      const current = await move(row, nextContext, phase, progress);
      if (phase !== 'reviewing' && phase !== 'failed') return result(current);
      const checkpointResult = await sendCheckpoint(current);
      return checkpointResult.ok ? result(current) : { ...checkpointResult, activity: toView(current, ports.pending) };
    });
  }

  return { run };
}

function canSubmitVerification(context: ActivityContext, report: Report): boolean {
  return context.phase === 'verifying' && Boolean(report.evidence);
}

/** Called only for native, pending interactions. The existing question keeps its resolver and authority. */
export async function noteBuddyActivityInteraction(
  ports: Pick<Ports, 'db' | 'assertCurrent' | 'notify' | 'publish'>,
  input: { sessionId: string; requestId?: string; pending: () => boolean },
) {
  ports.assertCurrent();
  const row = await childActivity(ports.db, input.sessionId);
  ports.assertCurrent();
  if (!row || row.status === 'completed') return;
  ports.notify(row.requestingBotId);
  if (!input.requestId || !input.pending()) return;
  const target = await canonicalForBot(ports.db, row.requestingBotId);
  if (!target || !input.pending()) return;
  const title = row.objective.replace(/[\\`*_{}\[\]<>!]/g, '\\$&');
  const taskLink = buildDeepLink('session/' + encodeURIComponent(input.sessionId) + '?device=local');
  await ports.publish(target, 'buddy-activity:decision:' + hash([row.id, input.requestId]),
    t('bots.activity.decisionMessage').replace(/{{title}}|{{taskLink}}/g, key => key === '{{title}}' ? title : taskLink), input.pending);
}
