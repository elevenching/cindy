import { t } from '../i18n.desktop.js';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { agentBotActivityRouteKey, parseAgentBotActivityRouteKey } from '../../shared/botDmThread.js';
import type { AgentBotActivityCloseout, AgentBotActivityItem, AgentBotActivityLifecycle, AgentBotActivityQuery } from '../../shared/agentBotActivities.js';
import { BUDDY_ACTIVITY_ROW_PREFIX, type BuddyActivityView } from '../../shared/buddyActivity.js';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import type { DbClient } from '../localDb/client/DbClient.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { botDelegations, botSessionLinks, messages, sessions } from '../localDb/schema.js';
import { projectPhaseToSummaryState } from './agentBotActivityPolicy.js';
import { agentBotAttachmentSummary } from './agentBotAttachments.js';
import { duplexMetaJson, duplexPaused, duplexRoot, duplexRootInput, duplexState, duplexSurface, duplexTargets } from './agentBotLedger.js';
import { extractPlainText } from './agentHandoff.js';
import { projectExecution, readExecutionFacts, type ExecutionRuntime } from './agentBotExecutionFactsCore.js';
import { readAgentBotGoalLoopFromMeta } from './agentBotGoalLoop.js';

const rootMessage = alias(messages, 'activity_root');
const legacySource = alias(messages, 'legacy_activity_source');
const rootMeta = sql`case when json_valid(${rootMessage.agentMeta}) then ${rootMessage.agentMeta} end`;
const closeoutInput = alias(messages, 'closeout_input');
const closeoutRoot = alias(messages, 'closeout_root');
const closeoutReply = alias(messages, 'closeout_reply');
const closeoutSession = alias(sessions, 'closeout_session');

function rootMetadataPath(key: 'agentBotArchivedAt' | 'agentBotCloseout' | 'agentBotRestoredAt' | 'agentBotLifecycle', rootId: string) {
  return /^activity-[a-f0-9]{40}$/.test(rootId) ? `$.${key}ByRoot."${rootId}"` : '$.' + key;
}

const LIFECYCLE_PHASES = new Set(['pending', 'cleaning', 'archiving', 'failed', 'archived']);
const LIFECYCLE_TRIGGERS = new Set(['main', 'pinned', 'activity', 'button', 'recovery']);

export function readAgentBotLifecycle(meta: unknown, rootId: string): AgentBotActivityLifecycle | undefined {
  try {
    const value = typeof meta === 'string' ? JSON.parse(meta) : meta;
    const direct = value && typeof value === 'object' && value.version === 1 && value.goal === 'archive' && value.rootId === rootId
      ? value : undefined;
    const raw = direct ?? (/^activity-[a-f0-9]{40}$/.test(rootId) ? value?.agentBotLifecycleByRoot?.[rootId] : value?.agentBotLifecycle);
    if (!raw || typeof raw !== 'object' || raw.version !== 1 || raw.goal !== 'archive'
      || raw.rootId !== rootId || typeof raw.requestId !== 'string' || !raw.requestId
      || !LIFECYCLE_PHASES.has(raw.phase) || !LIFECYCLE_TRIGGERS.has(raw.trigger)
      || typeof raw.requestedAt !== 'number' || typeof raw.updatedAt !== 'number'
      || typeof raw.attempts !== 'number') return undefined;
    return raw as AgentBotActivityLifecycle;
  } catch {
    return undefined;
  }
}

export function readAgentBotLifecycles(meta: unknown): AgentBotActivityLifecycle[] {
  try {
    const value = typeof meta === 'string' ? JSON.parse(meta) : meta;
    if (!value || typeof value !== 'object') return [];
    const candidates = [
      value.agentBotLifecycle,
      ...Object.values(value.agentBotLifecycleByRoot ?? {}),
    ];
    return candidates.flatMap(item => {
      const rootId = item && typeof item === 'object' ? (item as { rootId?: unknown }).rootId : undefined;
      if (typeof rootId !== 'string') return [];
      const record = readAgentBotLifecycle({ agentBotLifecycle: item, agentBotLifecycleByRoot: { [rootId]: item } }, rootId);
      return record ? [record] : [];
    });
  } catch {
    return [];
  }
}

export function writeAgentBotActivityLifecycle(
  owner: Parameters<typeof writeActivityRoot>[0], sessionId: string, rootId: string, lifecycle: AgentBotActivityLifecycle,
  beforeWrite?: () => void,
) {
  const path = rootMetadataPath('agentBotLifecycle', rootId);
  return writeActivityRoot(owner, sessionId, rootId,
    sql`json_set(${duplexMetaJson}, ${path}, json(${JSON.stringify(lifecycle)}))`, beforeWrite);
}

export function readAgentBotArchiveTime(meta: unknown, rootId: string): number | null {
  try {
    const value = typeof meta === 'string' ? JSON.parse(meta) : meta;
    const time = /^activity-[a-f0-9]{40}$/.test(rootId) ? value?.agentBotArchivedAtByRoot?.[rootId] : value?.agentBotArchivedAt;
    return typeof time === 'number' ? time : null;
  } catch {
    return null;
  }
}

export function readAgentBotCloseoutReceipt(meta: unknown, rootId: string): AgentBotActivityCloseout | undefined {
  try {
    const value = typeof meta === 'string' ? JSON.parse(meta) : meta;
    const raw = !value || typeof value !== 'object' ? undefined
      : /^activity-[a-f0-9]{40}$/.test(rootId)
        ? value.agentBotCloseoutByRoot && typeof value.agentBotCloseoutByRoot === 'object'
          ? value.agentBotCloseoutByRoot[rootId] : undefined
        : value.agentBotCloseout;
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !Array.isArray(raw.items)) return undefined;
    return raw as AgentBotActivityCloseout;
  } catch {
    return undefined;
  }
}

const rootJson = sql`case when json_valid(${rootMessage.agentMeta}) then ${rootMessage.agentMeta} end`;
const archivedAt = sql<number | null>`json_extract(${rootJson},
  case when ${rootMessage.clientId} = ${duplexRoot} then '$.agentBotArchivedAt'
    else '$.agentBotArchivedAtByRoot."' || ${duplexRoot} || '"' end)`;

export const duplexRootArchivedAt = sql<number | null>`json_extract(${duplexMetaJson}, '$.agentBotArchivedAt')`;

async function writeActivityRoot(
  owner: { client: DbClient; assertCurrent(): void },
  sessionId: string,
  rootId: string,
  patch: ReturnType<typeof sql>,
  beforeWrite = owner.assertCurrent,
  guard?: ReturnType<typeof sql>,
): Promise<boolean> {
  owner.assertCurrent();
  const [row] = await drizzleForWrite(owner.client, beforeWrite).update(messages)
    .set({ agentMeta: patch })
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'),
      isNull(messages.rewindAt), duplexSurface, guard,
      sql`exists (select 1 from ${duplexTargets} where ${duplexRoot} = ${rootId} and ${duplexRootInput} = ${messages.clientId} and ${duplexState} <> 'accepted')`,
      sql`exists (select 1 from ${sessions} where ${sessions.id} = ${messages.sessionId}
        and ${sessions.status} = 'active'
        and (${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt}))`))
    .returning({ id: messages.id });
  owner.assertCurrent();
  return Boolean(row);
}

export function writeAgentBotActivityArchive(
  owner: Parameters<typeof writeActivityRoot>[0], sessionId: string, rootId: string, timestamp: number | null,
  beforeWrite?: () => void,
) {
  const archivePath = rootMetadataPath('agentBotArchivedAt', rootId);
  const closeoutPath = rootMetadataPath('agentBotCloseout', rootId);
  return writeActivityRoot(owner, sessionId, rootId, timestamp === null
    ? sql`json_set(json_remove(${duplexMetaJson}, ${archivePath}, ${closeoutPath}, ${rootMetadataPath('agentBotLifecycle', rootId)}),
      ${rootMetadataPath('agentBotRestoredAt', rootId)}, ${Date.now()})`
    : sql`json_set(${duplexMetaJson}, ${archivePath}, ${timestamp})`, beforeWrite);
}

interface CloseoutWriteGuard {
  corrections?: { input: string; delivery: string }[];
  clearedAt: number | null;
  inputRevision: string;
  replyId?: string;
  sourceId?: string;
  botId: string;
  executions?: { activityId: string; sessionId: string; revision: number; endedAt?: number }[];
  beforeWrite(): void;
}

function closeoutGuard(sessionId: string, rootId: string, guard: CloseoutWriteGuard) {
  const meta = sql`case when json_valid(${closeoutInput.agentMeta}) then ${closeoutInput.agentMeta} end`;
  const targets = sql`json_each(coalesce(json_extract(${meta}, '$.buddyParallel.targets'),
    json_array(json_extract(${meta}, '$.buddyParallel'))))`;
  const inputs = sql`from ${messages} as closeout_input where ${closeoutInput.sessionId} = ${sessionId}
    and ${closeoutInput.role} = 'user' and ${closeoutInput.rewindAt} is null
    and json_extract(${meta}, '$.buddyParallel.surface') = 'agent-duplex'
    and (${guard.clearedAt} is null or ${closeoutInput.createdAt} > ${guard.clearedAt})`;
  const replyMeta = sql`case when json_valid(${closeoutReply.agentMeta}) then ${closeoutReply.agentMeta} end`;
  const closeoutRootMeta = sql`case when json_valid(${closeoutRoot.agentMeta}) then ${closeoutRoot.agentMeta} end`;
  const targetRoot = sql`json_extract(closeout_target.value, '$.rootId')`;
  const targetRootInput = sql`coalesce(json_extract(closeout_target.value, '$.rootInputId'), ${targetRoot})`;
  const legacyRootInput = sql`case when ${targetRootInput} = ${targetRoot}
    and ${targetRoot} like 'activity-%' and length(${targetRoot}) = 49 then (
      select ${legacySource.clientId} from ${messages} as legacy_activity_source
      where ${legacySource.sessionId} = ${sessionId} and ${legacySource.role} = 'user'
        and ${legacySource.rewindAt} is null
        and (${guard.clearedAt} is null or ${legacySource.createdAt} > ${guard.clearedAt})
        and exists (select 1 from json_each(json_extract(
          case when json_valid(${legacySource.agentMeta}) then ${legacySource.agentMeta} end, '$.buddyParallel.targets'
        )) as source_target where json_extract(source_target.value, '$.rootId') = ${targetRoot}
          and json_extract(source_target.value, '$.rootInputId') = ${legacySource.clientId})
      limit 1
    ) end`;
  const inputRevision = sql`(select max(${closeoutInput}.rowid) || ':' || count(*)
    from ${messages} as closeout_input
    join json_each(coalesce(json_extract(${meta}, '$.buddyParallel.targets'),
      json_array(json_extract(${meta}, '$.buddyParallel')))) as closeout_target
    join ${messages} as closeout_root
      on ${closeoutRoot.sessionId} = ${closeoutInput.sessionId}
      and ${closeoutRoot.clientId} = coalesce(${legacyRootInput}, ${targetRootInput})
      and ${closeoutRoot.role} = 'user' and ${closeoutRoot.rewindAt} is null
      and (${guard.clearedAt} is null or ${closeoutRoot.createdAt} > ${guard.clearedAt})
    where ${closeoutInput.sessionId} = ${sessionId}
      and ${closeoutInput.role} = 'user' and ${closeoutInput.rewindAt} is null
      and json_extract(${meta}, '$.buddyParallel.surface') = 'agent-duplex'
      and (${guard.clearedAt} is null or ${closeoutInput.createdAt} > ${guard.clearedAt})
      and ${targetRoot} = ${rootId}
      and json_extract(${closeoutRootMeta}, '$.buddyParallel.receipt') is null
      and json_extract(${closeoutRootMeta}, '$.buddyParallel.systemEvent') is null
      and coalesce(json_extract(${closeoutRootMeta}, '$.buddyParallel.routingOutcome'), '') <> 'classifying'
      and json_extract(closeout_target.value, '$.state') in ('accepted', 'running', 'completed', 'failed', 'interrupted'))`;
  const expectedExecutions = guard.executions?.length ? sql`
    and not exists (select 1 from json_each(${JSON.stringify(guard.executions)}) as expected
      where not exists (select 1 from ${botDelegations} join ${sessions}
        on ${sessions.id} = ${botDelegations.childSessionId}
        where ${botDelegations.id} = ${BUDDY_ACTIVITY_ROW_PREFIX} || json_extract(expected.value, '$.activityId')
          and ${botDelegations.childSessionId} = json_extract(expected.value, '$.sessionId')
          and ${botDelegations.runSequence} = json_extract(expected.value, '$.revision')
          and ${botDelegations.parentSessionId} = ${sessionId} and ${botDelegations.requestingBotId} = ${guard.botId}
          and ((${botDelegations.status} = 'completed' and ${botDelegations.completionDeliveredAt} is not null)
            or (json_extract(expected.value, '$.endedAt') is not null
              and json_extract(${botDelegations.contextRefsJson}, '$.duplex.rootId') = ${rootId}
              and (${botDelegations.status} in ('completed', 'failed') or json_extract(${botDelegations.contextRefsJson}, '$.manualClosedAt') > 0)
              and coalesce(json_extract(${botDelegations.contextRefsJson}, '$.manualClosedAt'), ${botDelegations.completionDeliveredAt},
                ${botDelegations.completedAt}) = json_extract(expected.value, '$.endedAt')))
          and ${sessions.status} in ('active', 'archived')))` : sql``;
  const replyGuard = guard.replyId ? sql`
    and exists (select 1 from ${messages} as closeout_reply where ${closeoutReply.sessionId} = ${sessionId}
      and ${closeoutReply.clientId} = ${guard.replyId} and ${closeoutReply.role} = 'assistant'
      and ${closeoutReply.rewindAt} is null and (${guard.clearedAt} is null or ${closeoutReply.createdAt} > ${guard.clearedAt})
      and json_extract(${replyMeta}, '$.turnCompleted') = 1
      and json_extract(${replyMeta}, '$.buddyParallel.rootId') = ${rootId})` : sql``;
  return sql`
    json_extract(${duplexMetaJson}, ${rootMetadataPath('agentBotArchivedAt', rootId)}) is null
    and exists (select 1 from ${sessions} as closeout_session join ${botSessionLinks}
      on ${botSessionLinks.sessionId} = ${closeoutSession.id} and ${botSessionLinks.botId} = ${guard.botId}
      and ${botSessionLinks.role} = 'canonical' and ${botSessionLinks.archivedAt} is null
      where ${closeoutSession.id} = ${sessionId} and ${closeoutSession.clearedAt} is ${guard.clearedAt})
    and ${inputRevision} = ${guard.inputRevision}
    and not exists (select 1 ${inputs}
      and ${closeoutInput.clientId} is not ${guard.sourceId ?? null}
      and ((json_extract(${meta}, '$.buddyParallel.state') = 'accepted'
        and json_extract(${meta}, '$.buddyParallel.receipt') is null
        and json_extract(${meta}, '$.buddyParallel.systemEvent') is null)
        or exists (select 1 from ${targets} as target where json_extract(target.value, '$.rootId') = ${rootId}
          and json_extract(target.value, '$.state') in ('accepted', 'running')
          and not (json_extract(target.value, '$.state') = 'running'
            and coalesce(json_extract(target.value, '$.delegated'), 0) = 1
            and json_extract(target.value, '$.pendingControl') is null
            and exists (select 1 from json_each(${JSON.stringify(guard.corrections ?? [])}) as correction
              join ${messages} as closeout_reply on ${closeoutReply.sessionId} = ${sessionId}
                and ${closeoutReply.clientId} = json_extract(correction.value, '$.delivery')
              where json_extract(correction.value, '$.input') = ${closeoutInput.clientId}
                and ${closeoutReply.role} = 'assistant' and ${closeoutReply.rewindAt} is null
                and (${guard.clearedAt} is null or ${closeoutReply.createdAt} > ${guard.clearedAt})
                and json_extract(${replyMeta}, '$.turnCompleted') = 1
                and json_extract(${replyMeta}, '$.replyToClientId') = ${closeoutInput.clientId}
                and json_extract(${replyMeta}, '$.buddyParallel.messageKind') = 'delivery'
                and json_extract(${replyMeta}, '$.buddyParallel.rootId') = ${rootId})))))
    ${replyGuard}
    ${expectedExecutions}`;
}

export function writeAgentBotActivityCloseout(
  owner: Parameters<typeof writeActivityRoot>[0], sessionId: string, rootId: string, receipt: AgentBotActivityCloseout,
  final?: CloseoutWriteGuard,
) {
  const closeoutPath = rootMetadataPath('agentBotCloseout', rootId);
  const updated = sql`json_set(${duplexMetaJson}, ${closeoutPath}, json(${JSON.stringify(receipt)}))`;
  return writeActivityRoot(owner, sessionId, rootId, updated,
    final?.beforeWrite, final && closeoutGuard(sessionId, rootId, final));
}

type InboxProjects = readonly { rootId: string; superseded?: boolean; view: BuddyActivityView; startedAt?: number; updatedAt?: number }[];

function activityInboxRootScope(
  query: Pick<AgentBotActivityQuery, 'sessionId' | 'rootId' | 'rootIds' | 'archived'>,
  bot: { clearedAt: number | null },
  excludeInputId?: string,
) {
  const root = duplexRoot;
  const state = duplexState;
  const legacyRootInput = sql`case when ${duplexRootInput} = ${root} and ${root} like 'activity-%'
    and length(${root}) = 49 then (
      select ${legacySource.clientId} from ${messages} as legacy_activity_source
      where ${legacySource.sessionId} = ${query.sessionId} and ${legacySource.role} = 'user'
        and ${legacySource.rewindAt} is null
        and (${bot.clearedAt} is null or ${legacySource.createdAt} > ${bot.clearedAt})
        and exists (select 1 from json_each(json_extract(
          case when json_valid(${legacySource.agentMeta}) then ${legacySource.agentMeta} end, '$.buddyParallel.targets'
        )) as source_target where json_extract(source_target.value, '$.rootId') = ${root}
          and json_extract(source_target.value, '$.rootInputId') = ${legacySource.clientId})
      limit 1
    ) end`;
  const visibleInChat = and(eq(messages.sessionId, query.sessionId), eq(messages.role, 'user'),
    isNull(messages.rewindAt), bot.clearedAt === null ? undefined : gt(messages.createdAt, bot.clearedAt));
  const rootJoin = and(eq(rootMessage.sessionId, messages.sessionId),
    eq(rootMessage.clientId, sql`coalesce(${legacyRootInput}, ${duplexRootInput})`),
    eq(rootMessage.role, 'user'), isNull(rootMessage.rewindAt),
    bot.clearedAt === null ? undefined : gt(rootMessage.createdAt, bot.clearedAt));
  const rootWhere = and(visibleInChat, duplexSurface, isNotNull(rootMessage.id), excludeInputId ? ne(messages.clientId, excludeInputId) : undefined,
    sql`typeof(${root}) = 'text' and length(${root}) between 1 and 256`,
    sql`json_extract(${rootMeta}, '$.buddyParallel.receipt') is null
      and json_extract(${rootMeta}, '$.buddyParallel.systemEvent') is null
      and coalesce(json_extract(${rootMeta}, '$.buddyParallel.routingOutcome'), '') <> 'classifying'`,
    sql`${state} in ('accepted', 'running', 'completed', 'failed', 'interrupted')`,
    query.rootId ? eq(root, query.rootId) : query.rootIds ? inArray(root, query.rootIds) : query.archived ? sql`${archivedAt} is not null` : isNull(archivedAt));
  const rootHaving = sql`max(case when ${state} <> 'accepted' then 1 else 0 end) = 1`;
  return { root, state, legacyRootInput, visibleInChat, rootJoin, rootWhere, rootHaving };
}

export async function countAgentBotActivityArchived(
  db: DbClient['drizzle'],
  query: Pick<AgentBotActivityQuery, 'sessionId'>,
  bot: { clearedAt: number | null },
): Promise<number> {
  const scope = activityInboxRootScope({ sessionId: query.sessionId, archived: true }, bot);
  const rows = await db.select({ root: scope.root }).from(messages)
    .innerJoin(duplexTargets, sql`true`)
    .leftJoin(rootMessage, scope.rootJoin)
    .where(scope.rootWhere)
    .groupBy(scope.root)
    .having(scope.rootHaving);
  return rows.length;
}

export async function readAgentBotActivityInbox(
  db: DbClient['drizzle'],
  query: AgentBotActivityQuery,
  bot: { botId: string; clearedAt: number | null; execution?: ExecutionRuntime },
  projectRows: InboxProjects | { active: InboxProjects; loadPage: (roots: string[]) => Promise<InboxProjects> },
  pending: (sessionId: string) => boolean,
  activityRunning: (sessionId: string) => boolean = () => false,
  excludeInputId?: string,
  completeIndex = false,
): Promise<AgentBotActivityItem[]> {
  const candidates = 'active' in projectRows ? projectRows.active : projectRows;
  const facts = await readExecutionFacts(db, query.sessionId, bot, pending, query.rootId ? [query.rootId] : query.rootIds);
  const active = new Set(candidates.filter(row =>
    row.view.phase !== 'completed' && row.view.phase !== 'failed').map(row => row.rootId));
  const times = new Map<string, number>();
  for (const { task, goal } of facts.values()) {
    if (['working', 'waiting', 'queued'].includes(task.phase)) active.add(task.rootId);
    if (goal) times.set(goal.rootId, Math.max(times.get(goal.rootId) ?? 0, goal.at));
  }
  const activeProjectIds = [...active];

  const { root, state, legacyRootInput, visibleInChat, rootJoin, rootWhere, rootHaving } = activityInboxRootScope(query, bot, excludeInputId);
  const noteAt = sql<number>`coalesce(json_extract(duplex_target.value, '$.executionNote.at'), 0)`;
  const executionAt = times.size ? sql`coalesce((select value from json_each(${JSON.stringify(Object.fromEntries(times))})
    where key = ${root}), 0)` : sql`0`;
  const delegationUpdatedAt = sql<number>`max(max(${messages.createdAt}, ${noteAt}))`;
  const updatedAt = sql<number>`max(${delegationUpdatedAt}, ${executionAt})`;
  const archiveTime = sql<number | null>`max(${archivedAt})`;
  const sortTime = query.archived ? archiveTime : updatedAt;
  const running = sql<number>`max(case when ${state} in ('accepted', 'running') then 1 else 0 end)`;
  const pendingDispatch = sql<number>`max(case when ${state} = 'accepted' or (${state} = 'running'
    and coalesce(json_extract(duplex_target.value, '$.delegated'), 0) = 0) then 1 else 0 end)`;
  const sourceClientId = sql<string>`max(${rootMessage.clientId})`;
  const settled = sql<number>`max(case when ${state} = 'completed' then ${messages.createdAt} else 0 end)`;
  const paused = sql<number>`max(case when ${state} = 'interrupted' and ${duplexPaused} = 1 then ${messages.createdAt} else 0 end)`;
  const failed = sql<number>`max(case when ${state} in ('failed', 'interrupted') then ${messages.createdAt} else 0 end)`;
  const isWorkTarget = sql`json_extract(duplex_target.value, '$.intent') is null`;
  const lastWorkRowid = sql<number>`coalesce(max(case when ${isWorkTarget} then ${messages}.rowid else 0 end), 0)`;
  const lastWorkAt = sql<number>`coalesce(max(case when ${isWorkTarget} then max(${messages.createdAt}, ${noteAt}) else 0 end), 0)`;
  const inputRevision = sql<string>`max(${messages}.rowid) || ':' || count(*)`;
  const rows = await db.select({ root, updatedAt, delegationUpdatedAt, lastWorkRowid, lastWorkAt, running, pendingDispatch, settled, failed, paused, archivedAt: archiveTime, inputRevision,
    ...(query.transcript && { sourceClientId }) }).from(messages)
    .innerJoin(duplexTargets, sql`true`)
    .leftJoin(rootMessage, rootJoin)
    .where(rootWhere)
    .groupBy(root)
    .having(and(rootHaving,
      query.olderThan ? and(query.archived ? undefined : eq(running, 0),
        !query.archived && activeProjectIds.length ? sql`not (${inArray(root, activeProjectIds)})` : undefined,
        or(lt(sortTime, query.olderThan.updatedAt),
          and(eq(sortTime, query.olderThan.updatedAt), lt(root, query.olderThan.rootId)))) : undefined))
    .orderBy(...(query.archived ? [] : [
      desc(activeProjectIds.length ? sql`case when ${inArray(root, activeProjectIds)} then 1 else ${running} end` : running),
    ]),
      desc(sortTime), desc(root))
    .limit(query.rootId ? 1 : query.rootIds?.length ?? (completeIndex ? -1 : 40));
  if (!rows.length) return [];
  const ids = rows.map(row => row.root);
  const page = 'active' in projectRows ? await projectRows.loadPage(ids) : projectRows;
  const visibleRoots = new Set(rows.filter(row => row.archivedAt === null).map(row => row.root));
  await Promise.all(page.map(({ view, rootId }) => {
    const entry = view.sessionId && visibleRoots.has(rootId) ? facts.get(view.sessionId) : undefined;
    if (entry?.task.rootId === rootId) return entry.verify?.();
  }));
  const projects = new Map<string, InboxProjects[number][]>();
  for (const row of page) {
    const existing = projects.get(row.rootId) ?? [];
    existing.push(row);
    projects.set(row.rootId, existing);
  }
  const sourceRows = await db.select({ id: messages.clientId, content: messages.content, root,
    closeout: sql<string | null>`json_extract(${duplexMetaJson},
      case when ${duplexRootInput} = ${root} then '$.agentBotCloseout'
        else '$.agentBotCloseoutByRoot."' || ${root} || '"' end)`,
    lifecycle: sql<string | null>`json_extract(${duplexMetaJson},
      case when ${duplexRootInput} = ${root} then '$.agentBotLifecycle'
        else '$.agentBotLifecycleByRoot."' || ${root} || '"' end)`,
    goalLoop: sql<string | null>`json_extract(${duplexMetaJson},
      case when ${duplexRootInput} = ${root} then '$.agentBotGoalLoop'
        else '$.agentBotGoalLoopByRoot."' || ${root} || '"' end)`,
    goal: sql<string | null>`json_extract(duplex_target.value, '$.new.goal')`,
    part: sql<string | null>`json_extract(duplex_target.value, '$.part')` }).from(messages)
    .innerJoin(duplexTargets, eq(duplexRootInput, messages.clientId))
    .where(and(visibleInChat, inArray(root, ids), duplexSurface));
  const sources = new Map(sourceRows.map(row => [row.root, row]));
  const goalTitle = sql<string | null>`json_extract(duplex_target.value, '$.goalUpdate.title')`;
  const failureReason = sql<string | null>`case when ${state} = 'failed' then json_extract(duplex_target.value, '$.failureReason') end`;
  const followUp = sql<string | null>`case when json_type(duplex_target.value, '$.followUp') = 'object'
    then json_extract(duplex_target.value, '$.followUp') end`;
  const updates = await db.select({ root, goalTitle, failureReason, noteAt, followUp, anchor: messages.clientId,
    owner: sql<number>`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null
      and json_extract(${duplexMetaJson}, '$.buddyParallel.systemEvent') is null`,
    retainAfterReport: sql<number>`json_extract(duplex_target.value, '$.retainAfterReport')`,
    noteSession: sql<string | null>`json_extract(duplex_target.value, '$.executionNote.sessionId')`,
    progress: sql<string | null>`json_extract(duplex_target.value, '$.executionNote.progress')`,
    description: sql<string | null>`json_extract(duplex_target.value, '$.goalUpdate.description')` }).from(messages)
    .innerJoin(duplexTargets, sql`true`)
    .where(and(visibleInChat, inArray(root, ids), duplexSurface, excludeInputId ? ne(messages.clientId, excludeInputId) : undefined,
      or(isNotNull(goalTitle), gt(noteAt, 0), sql`length(trim(${failureReason})) > 0`,
        sql`json_extract(duplex_target.value, '$.directSession') is not null or json_extract(duplex_target.value, '$.intent') is not null`)))
    .orderBy(desc(messages.createdAt), desc(sql`${messages}.rowid`));
  const goals = new Map<string, { title: string; description: string }>();
  const notes = new Map<string, typeof updates[number]>();
  const failureReasons = new Map<string, string>();
  const retained = new Set<string>();
  const tracking = new Map<string, AgentBotActivityItem['followUp']>();
  for (const row of updates) {
    if (row.owner && row.anchor && !tracking.has(row.root)) {
      if (row.retainAfterReport) retained.add(row.root);
      const record = row.followUp && JSON.parse(row.followUp);
      tracking.set(row.root, record ? { anchor: row.anchor, revision: record.revision, state: record.state,
        ...(record.summary && { summary: record.summary }) } : undefined);
    }
    if (row.noteSession && row.progress && !notes.has(row.noteSession)) notes.set(row.noteSession, row);
    if (row.goalTitle && row.description && !goals.has(row.root)) goals.set(row.root, { title: row.goalTitle, description: row.description });
    if (row.failureReason && !failureReasons.has(row.root)) failureReasons.set(row.root, row.failureReason);
  }
  const links = await db.select({ route: botSessionLinks.routeKey, id: sessions.id, title: sessions.title })
    .from(botSessionLinks).innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(eq(botSessionLinks.botId, bot.botId), eq(botSessionLinks.role, 'thread'),
      isNull(botSessionLinks.archivedAt), eq(sessions.source, 'bot'), inArray(sessions.status, ['active', 'archived']),
      inArray(botSessionLinks.routeKey, ids.map(id => agentBotActivityRouteKey(query.sessionId, id)))));
  const lanes = new Map(links.map(link => [parseAgentBotActivityRouteKey(link.route)?.rootClientId, link]));
  const [queue] = query.transcript ? await db.select({ count: sql<number>`count(*)` }).from(messages)
    .where(and(visibleInChat, duplexSurface, sql`json_extract(${duplexMetaJson}, '$.buddyParallel.receipt') is null`,
      or(and(sql`json_extract(${duplexMetaJson}, '$.buddyParallel.state') = 'accepted'`,
        sql`json_extract(case when json_valid(${messages.content}) then ${messages.content} end, '$.activityRootId') = ${rows[0]!.root}`),
      sql`exists (select 1 from ${duplexTargets} where ${root} = ${rows[0]!.root} and ${state} = 'running'
        and coalesce(json_extract(duplex_target.value, '$.deliveredToActivity'), 0) = 0
        and coalesce(json_extract(duplex_target.value, '$.delegated'), 0) = 0)`))) : [];
  const executionIds = query.rootId
    ? [...new Set((projects.get(rows[0]!.root) ?? []).flatMap(({ view }) => view.sessionId ? [view.sessionId] : []))]
    : [];
  const executions = executionIds.length ? await db.select({ id: sessions.id, title: sessions.title })
    .from(sessions).where(and(inArray(sessions.id, executionIds), ne(sessions.status, 'deleted'))) : [];
  const executionTitles = new Map(executions.map(row => [row.id, row.title.trim()]));
  return rows.map(row => {
    const source = sources.get(row.root);
    const lane = lanes.get(row.root);
    const original = projects.get(row.root) ?? [];
    const historical = new Set(original.filter(project => project.superseded
      && !original.some(other => other.view.sessionId === project.view.sessionId && !other.superseded))
      .map(project => project.view.sessionId));
    const execution = (sessionId: string | null) => {
      const fact = sessionId && facts.get(sessionId);
      if (fact && historical.has(sessionId) && !['queued', 'working', 'waiting'].includes(fact.task.phase)) return;
      return fact && fact.task.rootId === row.root && row.archivedAt === null ? fact : undefined;
    };
    const executionTimes: NonNullable<AgentBotActivityItem['executionTimes']> = {};
    const related = (projects.get(row.root) ?? []).map(({ view: project, startedAt, updatedAt }) => {
      const title = project.sessionId ? executionTitles.get(project.sessionId) : undefined;
      const note = project.sessionId && notes.get(project.sessionId);
      const latest = note && note.root === row.root && note.noteAt >= (updatedAt ?? row.updatedAt) ? note : undefined;
      if (historical.has(project.sessionId) && !execution(project.sessionId)) return { ...project, superseded: true as const,
        ...(title && { title }), progress: t('bots.activity.superseded') };
      const task = execution(project.sessionId)?.task;
      if (query.transcript && startedAt !== undefined && updatedAt !== undefined) {
        executionTimes[project.id] = { startedAt, updatedAt: task?.at || latest?.noteAt || updatedAt,
          ...(task?.result?.clientId && { resultClientId: task.result.clientId }) };
      }
      return projectExecution({ ...project, ...(title && title !== DEFAULT_DRAFT_SESSION_TITLE && { title }),
        ...(latest && { progress: latest.progress }) }, task);
    });
    const judgments = related.flatMap(project => execution(project.sessionId)?.goal ?? [])
      .sort((left, right) => right.position - left.position);
    const phases = original.map(({ view, superseded }) => execution(view.sessionId)?.goal?.state
      ?? (superseded ? execution(view.sessionId)?.task.phase ?? 'completed' : view.phase));
    const reviewing = phases.includes('reviewing');
    const followUp = row.archivedAt === null ? tracking.get(row.root) : undefined;
    const closeout = source?.closeout
      ? readCloseout(source.closeout, row.delegationUpdatedAt, row.inputRevision, row.lastWorkRowid, row.lastWorkAt)
      : undefined;
    const lifecycle = source?.lifecycle ? readLifecycleSummary(source.lifecycle, row.root, row.archivedAt) : undefined;
    const parsedGoalLoop = source?.goalLoop ? readGoalLoopSummary(source.goalLoop, row.root) : undefined;
    const waitCode = parsedGoalLoop?.progress.blockers?.[0]?.code;
    const goalLoop = parsedGoalLoop ? { rootId: parsedGoalLoop.rootId, sourceInputId: parsedGoalLoop.sourceInputId,
      requirement: parsedGoalLoop.requirement, state: parsedGoalLoop.state, phase: parsedGoalLoop.progress.phase,
      attempts: parsedGoalLoop.progress.attempts, closeoutAttempts: parsedGoalLoop.progress.closeoutAttempts,
      retryAttempts: parsedGoalLoop.progress.retryAttempts, updatedAt: parsedGoalLoop.updatedAt,
      ...(parsedGoalLoop.state === 'waiting_system' ? { summary: waitCode === 'unrouted_input'
        ? t('bots.activity.routingWait') : waitCode === 'automation'
        ? t('bots.activity.closeoutReason.automation') : t('bots.activity.waitingSystemHint') }
        : parsedGoalLoop.progress.summary && { summary: parsedGoalLoop.progress.blockers?.some(entry => entry.code === 'decision_failed')
        ? t('bots.activity.closeoutFailure.changed') : parsedGoalLoop.progress.summary }),
      ...(parsedGoalLoop.progress.lastError && { lastError: t('bots.activity.closeoutFailure.inspection') }) } : undefined;
    const closeoutCompleted = closeout?.phase === 'completed' && closeout.goalStatus !== 'incomplete';
    const lifecycleFailed = lifecycle?.phase === 'failed';
    const supersededFailure = historical.size > 0 && phases.every(phase => phase === 'completed')
      && Boolean(closeout) && closeout?.goalStatus !== 'incomplete';
    const state: AgentBotActivityItem['state'] =
      followUp?.state === 'paused' || followUp?.state === 'unconfirmed' || phases.includes('waiting') || (lane && pending(lane.id)) ? 'waiting'
        : (reviewing ? row.pendingDispatch : row.running) || (lane && activityRunning(lane.id)) || phases.some(phase =>
          phase === 'running' || projectPhaseToSummaryState(phase) === 'running') || original.some(({ view }) =>
          view.phase === 'reviewing' && view.sessionId && !execution(view.sessionId) && activityRunning(view.sessionId)) ? 'running'
        : followUp?.state === 'waiting' ? 'reviewing'
        : lifecycleFailed || judgments.length && phases.includes('failed') && !closeoutCompleted ? 'failed'
        : reviewing ? 'reviewing'
        : judgments.length || supersededFailure ? 'completed'
        : row.paused > row.settled && row.paused >= row.failed ? 'waiting'
        : (row.failed > row.settled || phases.includes('failed')) && !closeoutCompleted ? 'failed' : 'completed';
    const fallback = source?.goal
      || (source?.part?.trim() || extractPlainText(source?.content) || agentBotAttachmentSummary(source?.content))
        .replace(/\s+/g, ' ').trim().slice(0, 100);
    const goal = judgments.find(item => item.goal)?.goal ?? goals.get(row.root);
    const title = goal?.title ?? (lane?.title && lane.title !== DEFAULT_DRAFT_SESSION_TITLE ? lane.title : fallback);
    const description = goal?.description ?? (query.transcript && (source?.part?.trim() || extractPlainText(source?.content).trim()));
    const failureReason = state === 'failed' ? lifecycleFailed
      ? lifecycle?.blockers?.length ? lifecycle.blockers.map(entry =>
        [entry.title, t('bots.activity.closeoutReason.' + entry.code)].filter(Boolean).join(' · ')).join(' / ')
        : t('bots.activity.lifecycleArchiveFailed')
      : judgments.length
        ? judgments.find(item => item.state === 'failed')?.progress
          ?? original.find(({ view, superseded }) => !superseded && view.phase === 'failed' && !execution(view.sessionId)?.goal)?.view.progress
        : failureReasons.get(row.root) : undefined;
    return { rootId: row.root, title,
      ...(followUp && { followUp }),
      ...(retained.has(row.root) && { retainAfterReport: true as const }),
      ...(description && { description }),
      sessionId: lane?.id ?? null, updatedAt: row.updatedAt, state,
      ...(judgments.length && { executionUpdated: true as const }),
      ...(judgments[0]?.result && (state === 'completed' || !judgments[0].result.sessionId)
        && { executionResult: judgments[0].result }),
      canSupplement: row.archivedAt === null && source?.root === row.root, projects: related, executionSessionCount: related.length,
      ...(row.archivedAt === null ? {} : { archivedAt: row.archivedAt }),
      ...(failureReason ? { failureReason } : {}),
      ...((query.rootId || query.olderThan) && { inputRevision: row.inputRevision }),
      ...(query.transcript && { sourceClientId: row.sourceClientId, queuedInputs: queue?.count ?? 0, executionTimes }),
      ...(closeout && { closeout }),
      ...(lifecycle && { lifecycle }),
      ...(goalLoop && { goalLoop }) };
  });
}

function readGoalLoopSummary(raw: string, rootId: string) {
  try {
    const value = JSON.parse(raw);
    return readAgentBotGoalLoopFromMeta({ agentBotGoalLoop: value }, typeof value?.rootId === 'string' ? value.rootId : rootId);
  } catch {
    return undefined;
  }
}

function readLifecycleSummary(raw: string, rootId: string, archivedAt: number | null) {
  const record = readAgentBotLifecycle(raw, rootId);
  if (record?.phase === 'failed' && archivedAt !== null && archivedAt > record.updatedAt) return undefined;
  return record && { phase: record.phase, goal: record.goal, requestId: record.requestId,
    ...(record.error ? { error: record.error } : {}),
    ...(record.blockers?.length ? { blockers: record.blockers } : {}) };
}

function readCloseout(
  raw: string,
  updatedAt: number,
  inputRevision: string,
  lastWorkRowid?: number,
  lastWorkAt?: number,
): AgentBotActivityCloseout | undefined {
  try {
    const value = JSON.parse(raw) as AgentBotActivityCloseout | null;
    if (!value || typeof value.id !== 'string' || !Array.isArray(value.items)) return;
    if (value.updatedAt === updatedAt && value.inputRevision === inputRevision) return value;
    if (value.phase === 'completed' && typeof value.inputRevision === 'string' && lastWorkRowid !== undefined && lastWorkAt !== undefined) {
      const savedRowid = Number(value.inputRevision.split(':')[0]);
      if (Number.isFinite(savedRowid) && savedRowid > 0 && lastWorkRowid <= savedRowid && lastWorkAt <= value.updatedAt) {
        return value;
      }
    }
  } catch {
  }
}
