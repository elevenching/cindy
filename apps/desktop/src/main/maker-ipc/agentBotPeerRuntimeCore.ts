import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { BuddyActivityView } from '../../shared/buddyActivity.js';
import { parallelBuddyTarget } from '../../shared/buddyParallelDm.js';
import type { AgentBotActivityCloseout, AgentBotActivityItem, AgentBotCloseoutItem } from '../../shared/agentBotActivities.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { messages } from '../localDb/schema.js';
import { reconcileAgentBotCloseoutTemporaries } from './agentBotActivityCloseout.js';
import {
  readAgentBotActivityInbox,
  readAgentBotArchiveTime,
  writeAgentBotActivityCloseout,
} from './agentBotActivityInbox.js';
import { hasAgentBotTemporaryContents, type AgentBotTemporaryScope } from './agentBotActivityTemporary.js';
import {
  agentBotPublicationId,
  duplexMetaJson,
  patchAgentBotTarget,
  readAgentBotActivityRoot,
  updateAgentBotInput,
} from './agentBotLedger.js';
import {
  dedupeActivityIds,
  evaluatePeerActivityCloseoutCheck,
  formatPeerCoordinationSummaryPrompt,
  summarizePeerBatchResults,
  type PeerActivityOperationResult,
  type PeerActivitySnapshot,
  type PeerCloseoutCheck,
  type PeerCloseoutCheckExecutionInput,
} from './agentBotPeerActivitiesCore.js';
import {
  orderedPeerBatchResults,
  type PeerCoordinationBatch,
  type PeerCoordinationStartResult,
  type PeerCoordinationTask,
} from './agentBotPeerCoordinationCore.js';
import { extractPlainText } from './agentHandoff.js';
import type { CloseoutExecution, CloseoutInventory } from './agentBotCloseoutRuntime.js';

export interface PeerRuntimeProject {
  activityId: string;
  rootId: string;
  sessionId: string;
  inputIds: string[];
  goal: string;
  conclusion?: string;
  evidence?: string;
  outputArtifacts: string;
  delivery?: { clientId: string; finishedAt?: number };
  view: BuddyActivityView;
}

export interface PeerRuntimeCloseoutResources {
  list(): Promise<CloseoutInventory & { activitySessionId: string | null }>;
  archive(sessionId: string, retain: boolean, assertCaller: () => void): Promise<AgentBotCloseoutItem>;
  recycle(sessionId: string, assertCaller?: () => void): Promise<AgentBotCloseoutItem[]>;
  releaseRuntime(sessionId: string, signal?: AbortSignal): Promise<AgentBotCloseoutItem['reason'] | 'absent' | undefined>;
  executionBusy(sessionId: string, input?: string): Promise<boolean>;
}

export interface PeerActivityRuntimePorts {
  db: DbClient['drizzle'];
  client: DbClient;
  assertCurrent(): void;
  pending(sessionId: string): boolean;
  activityRunning(sessionId: string): boolean;
  parentSessionId: string;
  botId: string;
  clearedAt: number | null;
  callerRootId: string;
  listProjects(rootId?: string): Promise<PeerRuntimeProject[]>;
  isCloseoutRunning(rootId: string): boolean;
  isSessionBusy(sessionId: string): boolean;
  hasBlockingInputs(rootId: string, excludeSourceId?: string, includeUnrouted?: boolean): Promise<boolean>;
  hasCoordinationJob(correlationId: string | undefined): boolean;
  temporaryOwner(): { root: string; registryRoot: string; assertCurrent(): void };
  buildCloseoutResources(rootId: string, item: AgentBotActivityItem, projects: PeerRuntimeProject[]): PeerRuntimeCloseoutResources;
  runArchiveMutation(
    rootId: string,
    archive: boolean,
    write: () => Promise<'ok' | 'busy' | 'changed' | 'pending'>,
  ): Promise<'ok' | 'busy' | 'changed' | 'pending'>;
  applyArchiveAction(rootId: string, action: 'archive' | 'restore', updatedAt?: number): Promise<'ok' | 'busy' | 'changed' | 'pending'>;
  observeAction(rootId: string, action: 'archive' | 'restore' | 'closeout'): void;
  notifyBot(force?: boolean): void;
  getLiveSession(sessionId: string): unknown;
  withSessionLock<T>(sessionId: string, operation: () => Promise<T>, label: string, signal?: AbortSignal): Promise<T>;
  readExecutionSessionStatuses(sessionIds: readonly string[]): Promise<Map<string, string | null>>;
}

async function readLatestResultExcerpts(
  ports: Pick<PeerActivityRuntimePorts, 'db' | 'assertCurrent' | 'parentSessionId' | 'clearedAt'>,
  rootIds: readonly string[],
): Promise<Map<string, string>> {
  const excerpts = new Map<string, string>();
  if (!rootIds.length) return excerpts;
  const rows = await ports.db.select({
    content: messages.content,
    rootId: sql<string>`json_extract(${duplexMetaJson}, '$.buddyParallel.rootId')`,
  }).from(messages).where(and(
    eq(messages.sessionId, ports.parentSessionId),
    eq(messages.role, 'assistant'),
    isNull(messages.rewindAt),
    ports.clearedAt === null ? undefined : gt(messages.createdAt, ports.clearedAt),
    sql`json_extract(${duplexMetaJson}, '$.buddyParallel.surface') = 'agent-duplex'
      and json_extract(${duplexMetaJson}, '$.turnCompleted') = 1
      and coalesce(json_extract(${duplexMetaJson}, '$.buddyParallel.messageKind'), 'delivery') in ('delivery', 'closeout')`,
    inArray(sql<string>`json_extract(${duplexMetaJson}, '$.buddyParallel.rootId')`, [...rootIds]),
  )).orderBy(desc(messages.createdAt), desc(messages.id)).limit(Math.max(128, rootIds.length * 4));
  ports.assertCurrent();
  for (const row of rows) {
    if (!row.rootId || excerpts.has(row.rootId)) continue;
    const text = extractPlainText(row.content).replace(/\s+/g, ' ').trim();
    if (text) excerpts.set(row.rootId, text.length <= 240 ? text : text.slice(0, 237) + '...');
  }
  return excerpts;
}

function isBenignLaneCoordinationTool(rawContent: string): boolean {
  try {
    const parsed = JSON.parse(rawContent) as { toolName?: unknown; input?: { name?: unknown } } | null;
    if (!parsed || typeof parsed.toolName !== 'string') return false;
    const toolName = parsed.toolName;
    if (toolName === 'buddy_activity' || toolName.endsWith('__buddy_activity')) return true;
    if (toolName.includes('cindy_helper') || toolName.includes('xdt_helper')) {
      return toolName.endsWith('list_tools')
        || toolName.endsWith('describe_tool')
        || parsed.input?.name === 'buddy_activity';
    }
    return false;
  } catch {
    return false;
  }
}

async function readLaneToolHistorySet(
  ports: Pick<PeerActivityRuntimePorts, 'db' | 'assertCurrent'>,
  laneIds: readonly string[],
): Promise<Set<string>> {
  const withTools = new Set<string>();
  if (!laneIds.length) return withTools;
  const rows = await ports.db.select({
    sessionId: messages.sessionId,
    content: messages.content,
  }).from(messages).where(and(
    inArray(messages.sessionId, [...laneIds]),
    eq(messages.role, 'tool_use'),
    isNull(messages.rewindAt),
  ));
  ports.assertCurrent();
  for (const row of rows) {
    if (!isBenignLaneCoordinationTool(row.content)) withTools.add(row.sessionId);
  }
  return withTools;
}

function mapExecutionToCheckInput(
  exec: CloseoutExecution,
  projects: readonly PeerRuntimeProject[],
): PeerCloseoutCheckExecutionInput {
  const matching = projects.filter(project => project.sessionId === exec.sessionId);
  const latest = matching.at(-1);
  const phases = exec.activities.map(activity => activity.phase);
  const deliveryVisible = exec.activities.every(activity => activity.deliveryVisible);
  const allCompleted = phases.every(phase => phase === 'completed');
  const artifactsPresent = !(exec.result.reason === 'delivery' && allCompleted && deliveryVisible);
  const deferReasons = new Set(['busy', 'viewed', 'draft', 'remote_viewed', 'window_unready']);
  const deferReason = exec.result.reason && deferReasons.has(exec.result.reason) ? exec.result.reason : undefined;
  return {
    sessionId: exec.sessionId,
    title: exec.title,
    status: exec.status,
    busy: exec.busy,
    protected: exec.protected,
    deliveryVisible,
    artifactsPresent,
    phases,
    projectPath: latest?.view.projectPath ?? null,
    workbenchUrl: latest?.view.workbenchUrl ?? null,
    deferReason,
    worktreeStatus: exec.worktree.status,
  };
}

async function evaluateCloseoutForItem(
  ports: PeerActivityRuntimePorts,
  item: AgentBotActivityItem,
  projects: PeerRuntimeProject[],
  laneHasToolHistory: boolean,
): Promise<PeerCloseoutCheck> {
  if (item.archivedAt !== undefined) {
    return evaluatePeerActivityCloseoutCheck({
      isSelf: item.rootId === ports.callerRootId,
      archived: true,
      canSupplement: item.canSupplement,
      closeoutInProgress: false,
      activityBusy: false,
      hasBlockingInputs: false,
      state: item.state,
      hasUnresolvedCloseout: false,
      hasTemporaryContents: false,
      hasLaneToolHistory: laneHasToolHistory,
      executions: [],
    });
  }
  const root = await readAgentBotActivityRoot(ports.db, ports.parentSessionId, item.rootId);
  ports.assertCurrent();
  const correlationId = root?.target.correlationId;
  const closeoutInProgress = item.closeoutInProgress === true || ports.isCloseoutRunning(item.rootId);
  const activityBusy = Boolean(item.sessionId && ports.isSessionBusy(item.sessionId))
    || ports.hasCoordinationJob(correlationId);
  const hasBlockingInputs = await ports.hasBlockingInputs(item.rootId, undefined, true);
  const resources = ports.buildCloseoutResources(item.rootId, item, projects);
  const inventory = await resources.list();
  const tempOwner = ports.temporaryOwner();
  let hasTemporaryContents = false;
  for (const temp of inventory.temporary) {
    const scope: AgentBotTemporaryScope = {
      parentSessionId: ports.parentSessionId,
      rootId: item.rootId,
      sessionId: temp.sessionId,
    };
    if (temp.hasUnregisteredEntries || (temp.hasRegistered && await hasAgentBotTemporaryContents(tempOwner, scope))) {
      hasTemporaryContents = true;
      break;
    }
  }
  return evaluatePeerActivityCloseoutCheck({
    isSelf: item.rootId === ports.callerRootId,
    archived: false,
    canSupplement: item.canSupplement && Boolean(root),
    closeoutInProgress,
    activityBusy,
    hasBlockingInputs,
    state: item.state,
    hasUnresolvedCloseout: Boolean(item.closeout && item.closeout.phase !== 'completed'),
    hasTemporaryContents,
    hasLaneToolHistory: laneHasToolHistory,
    executions: inventory.executions.map(exec => mapExecutionToCheckInput(exec, projects)),
  });
}

export async function inspectPeerActivities(
  ports: PeerActivityRuntimePorts,
  options: {
    includeArchived?: boolean;
    activityIds?: readonly string[];
    includeCloseoutCheck?: boolean;
  } = {},
): Promise<{ activities: PeerActivitySnapshot[]; openCount: number; archivedCount: number }> {
  const allProjects = await ports.listProjects();
  const projectsByRoot = new Map<string, PeerRuntimeProject[]>();
  for (const project of allProjects) {
    const list = projectsByRoot.get(project.rootId) ?? [];
    list.push(project);
    projectsByRoot.set(project.rootId, list);
  }
  const requestedIds = options.activityIds ? dedupeActivityIds(options.activityIds) : undefined;
  if (requestedIds && requestedIds.length === 0) {
    return { activities: [], openCount: 0, archivedCount: 0 };
  }
  const botScope = { botId: ports.botId, clearedAt: ports.clearedAt };
  const itemsByRoot = new Map<string, AgentBotActivityItem>();
  if (requestedIds?.length) {
    const requestedItems = await readAgentBotActivityInbox(
      ports.db,
      { sessionId: ports.parentSessionId, rootIds: requestedIds },
      botScope,
      allProjects,
      ports.pending,
      ports.activityRunning,
      undefined,
      false,
    );
    for (const item of requestedItems) itemsByRoot.set(item.rootId, item);
  } else {
    const openItems = await readAgentBotActivityInbox(
      ports.db,
      { sessionId: ports.parentSessionId },
      botScope,
      allProjects,
      ports.pending,
      ports.activityRunning,
      undefined,
      true,
    );
    for (const item of openItems) itemsByRoot.set(item.rootId, item);
    if (options.includeArchived === true) {
      const archivedItems = await readAgentBotActivityInbox(
        ports.db,
        { sessionId: ports.parentSessionId, archived: true },
        botScope,
        allProjects,
        ports.pending,
        ports.activityRunning,
        undefined,
        true,
      );
      for (const item of archivedItems) {
        if (!itemsByRoot.has(item.rootId)) itemsByRoot.set(item.rootId, item);
      }
    }
  }
  ports.assertCurrent();
  const orderedItems = requestedIds
    ? requestedIds.flatMap(id => {
      const item = itemsByRoot.get(id);
      return item ? [item] : [];
    })
    : [...itemsByRoot.values()];
  const allExecutionIds = [...new Set(orderedItems.flatMap(item =>
    (projectsByRoot.get(item.rootId) ?? []).map(project => project.sessionId)))];
  const openLaneIds = [...new Set(orderedItems.flatMap(item =>
    item.archivedAt === undefined && item.sessionId ? [item.sessionId] : []))];
  const [excerpts, executionStatuses, laneToolSet] = await Promise.all([
    readLatestResultExcerpts(ports, orderedItems.map(item => item.rootId)),
    ports.readExecutionSessionStatuses(allExecutionIds),
    options.includeCloseoutCheck !== false ? readLaneToolHistorySet(ports, openLaneIds) : Promise.resolve(new Set<string>()),
  ]);

  const activities: PeerActivitySnapshot[] = [];
  let openCount = 0;
  let archivedCount = 0;
  for (const item of orderedItems) {
    const archived = item.archivedAt !== undefined;
    if (archived) archivedCount++;
    else openCount++;
    const projects = projectsByRoot.get(item.rootId) ?? [];
    const closeoutInProgress = !archived && (item.closeoutInProgress === true || ports.isCloseoutRunning(item.rootId));
    const closeoutCheck = options.includeCloseoutCheck !== false
      ? await evaluateCloseoutForItem(
        ports,
        { ...item, closeoutInProgress },
        projects,
        Boolean(item.sessionId && laneToolSet.has(item.sessionId)),
      )
      : undefined;
    const excerpt = excerpts.get(item.rootId);
    activities.push({
      rootId: item.rootId,
      title: item.title,
      state: item.state,
      archived,
      archivedAt: item.archivedAt ?? null,
      updatedAt: item.updatedAt,
      sessionId: item.sessionId,
      canSupplement: item.canSupplement,
      closeoutInProgress,
      isSelf: item.rootId === ports.callerRootId,
      ...(excerpt ? { latestResultExcerpt: excerpt } : {}),
      executions: projects.map(project => ({
        activityId: project.activityId,
        sessionId: project.sessionId,
        title: project.view.title,
        phase: project.view.phase,
        projectPath: project.view.projectPath ?? null,
        projectName: project.view.projectName ?? null,
        workbenchUrl: project.view.workbenchUrl,
        sessionStatus: executionStatuses.get(project.sessionId) ?? null,
      })),
      ...(closeoutCheck ? { closeoutCheck } : {}),
    });
  }
  return { activities, openCount, archivedCount };
}

export async function runHostDirectPeerCloseout(
  ports: PeerActivityRuntimePorts,
  targetRootId: string,
  signal: AbortSignal,
): Promise<
  | PeerActivityOperationResult
  | { outcome: 'needs_delegation'; title?: string; check: PeerCloseoutCheck }
> {
  if (targetRootId === ports.callerRootId) {
    return { rootId: targetRootId, outcome: 'skipped', reason: 'self', blockers: [{ code: 'self' }] };
  }
  let outcome: PeerActivityOperationResult | { outcome: 'needs_delegation'; title?: string; check: PeerCloseoutCheck } = {
    rootId: targetRootId,
    outcome: 'failed',
    mode: 'host_direct',
    reason: 'changed',
  };
  await ports.runArchiveMutation(targetRootId, true, async () => {
    const projects = await ports.listProjects(targetRootId);
    const [item] = await readAgentBotActivityInbox(
      ports.db,
      { sessionId: ports.parentSessionId, rootId: targetRootId },
      { botId: ports.botId, clearedAt: ports.clearedAt },
      projects,
      ports.pending,
      ports.activityRunning,
    );
    const root = await readAgentBotActivityRoot(ports.db, ports.parentSessionId, targetRootId);
    ports.assertCurrent();
    if (!item || !root || !item.inputRevision) {
      outcome = { rootId: targetRootId, outcome: 'skipped', reason: 'not_found', blockers: [{ code: 'not_found' }] };
      return 'changed';
    }
    const inputRevision = item.inputRevision;
    if (item.archivedAt !== undefined || readAgentBotArchiveTime(root.agentMeta, targetRootId) !== null) {
      outcome = {
        rootId: targetRootId,
        title: item.title,
        outcome: 'already_archived',
        mode: 'host_direct',
        verifiedArchived: true,
        currentState: item.state,
      };
      return 'ok';
    }
    const laneTools = item.sessionId ? await readLaneToolHistorySet(ports, [item.sessionId]) : new Set<string>();
    const check = await evaluateCloseoutForItem(
      ports,
      item,
      projects,
      Boolean(item.sessionId && laneTools.has(item.sessionId)),
    );
    if (check.recommendedPath !== 'host_direct') {
      if (check.recommendedPath === 'delegate_activity') {
        outcome = { outcome: 'needs_delegation', title: item.title, check };
      } else {
        outcome = {
          rootId: targetRootId,
          title: item.title,
          outcome: 'blocked',
          mode: 'host_direct',
          reason: check.blockers[0]?.code ?? 'blocked',
          blockers: check.blockers,
          verifiedArchived: false,
          currentState: item.state,
        };
      }
      return 'changed';
    }

    const resources = ports.buildCloseoutResources(targetRootId, item, projects);
    const inventory = await resources.list();
    let items: AgentBotCloseoutItem[] = [];
    for (const exec of inventory.executions) {
      if (exec.status === 'active') {
        const archivedExec = await resources.archive(exec.sessionId, false, () => ports.assertCurrent());
        items.push(archivedExec);
        if (archivedExec.state !== 'archived' && archivedExec.state !== 'recycled') {
          outcome = {
            rootId: targetRootId,
            title: item.title,
            outcome: 'failed',
            mode: 'host_direct',
            reason: archivedExec.reason ?? 'archive_failed',
            verifiedArchived: false,
            currentState: item.state,
          };
          return 'changed';
        }
      } else {
        items.push(exec.result);
      }
    }

    const executionIds = [...new Set([...projects.map(project => project.sessionId), ...(item.sessionId ? [item.sessionId] : [])])].sort();
    items = await reconcileAgentBotCloseoutTemporaries(items, executionIds, id => resources.recycle(id, () => ports.assertCurrent()));
    if (items.some(entry => entry.resource === 'temporary' && entry.state === 'pending')) {
      outcome = {
        rootId: targetRootId,
        title: item.title,
        outcome: 'failed',
        mode: 'host_direct',
        reason: 'temporary_pending',
        verifiedArchived: false,
        currentState: item.state,
      };
      return 'changed';
    }

    for (const sessionId of executionIds) {
      const releaseResult = await resources.releaseRuntime(sessionId, signal);
      if (releaseResult && releaseResult !== 'absent') {
        outcome = {
          rootId: targetRootId,
          title: item.title,
          outcome: 'failed',
          mode: 'host_direct',
          reason: releaseResult,
          verifiedArchived: false,
          currentState: item.state,
        };
        return 'changed';
      }
      items.push({
        sessionId,
        title: sessionId === item.sessionId ? item.title : projects.find(p => p.sessionId === sessionId)?.view.title ?? sessionId,
        resource: 'runtime',
        state: releaseResult === 'absent' ? 'absent' : 'recycled',
      });
    }

    const closeoutReceipt: AgentBotActivityCloseout = {
      id: randomUUID(),
      updatedAt: item.updatedAt,
      inputRevision,
      mode: 'fast',
      phase: 'completed',
      summary: 'Host-verified batch closeout',
      items,
    };

    const correlationId = root.target.correlationId;
    const commitWrite = () => writeAgentBotActivityCloseout(
      { client: ports.client, assertCurrent: () => ports.assertCurrent() },
      ports.parentSessionId,
      targetRootId,
      closeoutReceipt,
      {
        clearedAt: ports.clearedAt,
        botId: ports.botId,
        inputRevision,
        beforeWrite: () => {
          ports.assertCurrent();
          signal.throwIfAborted();
          if (ports.hasCoordinationJob(correlationId)
            || (item.sessionId && ports.isSessionBusy(item.sessionId))
            || executionIds.some(id => Boolean(ports.getLiveSession(id)) || ports.isSessionBusy(id))) {
            throw new Error('The activity became busy before closeout commit.');
          }
        },
        executions: projects.map(project => ({
          activityId: project.activityId,
          sessionId: project.sessionId,
          revision: project.view.revision,
        })),
      },
    );
    const lock = (index: number): Promise<boolean> => {
      const id = executionIds[index];
      return id ? ports.withSessionLock(id, () => lock(index + 1), 'agent-bot-peer-closeout-commit', signal) : commitWrite();
    };
    const written = await lock(0).catch(() => false);
    if (!written) {
      outcome = {
        rootId: targetRootId,
        title: item.title,
        outcome: 'failed',
        mode: 'host_direct',
        reason: 'changed',
        verifiedArchived: false,
        currentState: item.state,
      };
      return 'changed';
    }
    ports.notifyBot(true);
    ports.observeAction(targetRootId, 'closeout');
    outcome = {
      rootId: targetRootId,
      title: item.title,
      outcome: 'closed',
      mode: 'host_direct',
      verifiedArchived: true,
      currentState: item.state,
    };
    return 'ok';
  });

  if (outcome.outcome === 'closed') {
    const [verified] = await readAgentBotActivityInbox(
      ports.db,
      { sessionId: ports.parentSessionId, rootId: targetRootId },
      { botId: ports.botId, clearedAt: ports.clearedAt },
      [],
      ports.pending,
    );
    if (!verified || verified.archivedAt === undefined) {
      return {
        rootId: targetRootId,
        title: outcome.title,
        outcome: 'failed',
        mode: 'host_direct',
        reason: 'verification_failed',
        verifiedArchived: false,
        currentState: verified?.state ?? null,
      };
    }
  }
  return outcome;
}

export async function managePeerActivities(
  ports: PeerActivityRuntimePorts,
  options: {
    batchId: string;
    sourceInputId: string;
    userRequestText: string;
    operation: 'closeout' | 'archive_only' | 'restore';
    activityIds: readonly string[];
    delegateComplex?: boolean;
    guidance?: string;
    signal: AbortSignal;
    startBatch(input: {
      batchId: string;
      botId: string;
      parentSessionId: string;
      coordinatorRootId: string;
      sourceInputId: string;
      operation: 'closeout' | 'consult';
      userRequestText: string;
      targetOrder: readonly string[];
      initialResults: readonly PeerActivityOperationResult[];
      pendingTasks: readonly PeerCoordinationTask[];
    }): PeerCoordinationStartResult;
  },
): Promise<PeerCoordinationStartResult> {
  const delegateComplex = options.delegateComplex !== false;
  const targetOrder = dedupeActivityIds(options.activityIds);
  const { activities } = await inspectPeerActivities(ports, {
    includeArchived: true,
    activityIds: targetOrder,
    includeCloseoutCheck: options.operation === 'closeout',
  });
  const byRoot = new Map(activities.map(activity => [activity.rootId, activity]));
  const initialResults: PeerActivityOperationResult[] = [];
  const pendingTasks: PeerCoordinationTask[] = [];

  for (const targetRootId of targetOrder) {
    if (targetRootId === ports.callerRootId) {
      initialResults.push({ rootId: targetRootId, outcome: 'skipped', reason: 'self', blockers: [{ code: 'self' }] });
      continue;
    }
    const item = byRoot.get(targetRootId);
    if (!item) {
      initialResults.push({ rootId: targetRootId, outcome: 'skipped', reason: 'not_found', blockers: [{ code: 'not_found' }] });
      continue;
    }
    if (options.operation === 'restore') {
      if (!item.archived) {
        initialResults.push({
          rootId: targetRootId,
          title: item.title,
          outcome: 'already_open',
          mode: 'host_direct',
          verifiedArchived: false,
          currentState: item.state,
        });
        continue;
      }
      const res = await ports.applyArchiveAction(targetRootId, 'restore');
      const [verified] = await readAgentBotActivityInbox(
        ports.db,
        { sessionId: ports.parentSessionId, rootId: targetRootId },
        { botId: ports.botId, clearedAt: ports.clearedAt },
        [],
        ports.pending,
      );
      const isRestored = res === 'ok' && Boolean(verified) && verified.archivedAt === undefined;
      initialResults.push({
        rootId: targetRootId,
        title: item.title,
        outcome: isRestored ? 'restored' : res === 'busy' ? 'blocked' : 'failed',
        mode: 'host_direct',
        ...(!isRestored ? { reason: res === 'ok' ? 'verification_failed' : res } : {}),
        verifiedArchived: verified ? verified.archivedAt !== undefined : null,
        currentState: verified?.state ?? item.state,
      });
      continue;
    }

    if (item.archived) {
      initialResults.push({
        rootId: targetRootId,
        title: item.title,
        outcome: 'already_archived',
        mode: 'host_direct',
        verifiedArchived: true,
        currentState: item.state,
      });
      continue;
    }
    if (item.closeoutInProgress) {
      initialResults.push({
        rootId: targetRootId,
        title: item.title,
        outcome: 'blocked',
        reason: 'closeout_in_progress',
        blockers: [{ code: 'closeout_in_progress' }],
        verifiedArchived: false,
        currentState: item.state,
      });
      continue;
    }

    if (options.operation === 'archive_only') {
      const res = await ports.applyArchiveAction(targetRootId, 'archive', item.updatedAt);
      const [verified] = await readAgentBotActivityInbox(
        ports.db,
        { sessionId: ports.parentSessionId, rootId: targetRootId },
        { botId: ports.botId, clearedAt: ports.clearedAt },
        [],
        ports.pending,
      );
      const isArchived = res === 'ok' && Boolean(verified) && verified.archivedAt !== undefined;
      initialResults.push({
        rootId: targetRootId,
        title: item.title,
        outcome: isArchived ? 'archived' : res === 'busy' ? 'blocked' : 'skipped',
        mode: 'host_direct',
        ...(!isArchived ? { reason: res === 'ok' ? 'verification_failed' : res } : {}),
        verifiedArchived: verified ? verified.archivedAt !== undefined : null,
        currentState: verified?.state ?? item.state,
      });
      continue;
    }

    const check = item.closeoutCheck;
    if (!check || check.recommendedPath === 'blocked') {
      initialResults.push({
        rootId: targetRootId,
        title: item.title,
        outcome: 'blocked',
        reason: check?.blockers[0]?.code ?? 'blocked',
        blockers: check?.blockers ?? [],
        verifiedArchived: false,
        currentState: item.state,
      });
      continue;
    }
    if (check.recommendedPath === 'host_direct') {
      const direct = await runHostDirectPeerCloseout(ports, targetRootId, options.signal);
      if (direct.outcome === 'needs_delegation') {
        if (delegateComplex) {
          pendingTasks.push({
            targetRootId,
            title: direct.title ?? item.title,
            mode: 'closeout',
            instruction: options.guidance,
          });
        } else {
          initialResults.push({
            rootId: targetRootId,
            title: direct.title ?? item.title,
            outcome: 'skipped',
            reason: direct.check.blockers[0]?.code ?? 'complex_closeout',
            blockers: direct.check.blockers,
            verifiedArchived: false,
            currentState: item.state,
          });
        }
      } else {
        initialResults.push(direct);
      }
      continue;
    }

    if (delegateComplex) {
      pendingTasks.push({
        targetRootId,
        title: item.title,
        mode: 'closeout',
        instruction: options.guidance,
      });
    } else {
      initialResults.push({
        rootId: targetRootId,
        title: item.title,
        outcome: 'skipped',
        reason: check.blockers[0]?.code ?? 'complex_closeout',
        blockers: check.blockers,
        verifiedArchived: false,
        currentState: item.state,
      });
    }
  }

  return options.startBatch({
    batchId: options.batchId,
    botId: ports.botId,
    parentSessionId: ports.parentSessionId,
    coordinatorRootId: ports.callerRootId,
    sourceInputId: options.sourceInputId,
    operation: 'closeout',
    userRequestText: options.userRequestText,
    targetOrder,
    initialResults,
    pendingTasks,
  });
}

export async function coordinatePeerActivities(
  ports: PeerActivityRuntimePorts,
  options: {
    batchId: string;
    sourceInputId: string;
    userRequestText: string;
    mode: 'consult' | 'closeout';
    targets: readonly { activity_id: string; instruction: string }[];
    startBatch(input: {
      batchId: string;
      botId: string;
      parentSessionId: string;
      coordinatorRootId: string;
      sourceInputId: string;
      operation: 'closeout' | 'consult';
      userRequestText: string;
      targetOrder: readonly string[];
      initialResults: readonly PeerActivityOperationResult[];
      pendingTasks: readonly PeerCoordinationTask[];
    }): PeerCoordinationStartResult;
  },
): Promise<PeerCoordinationStartResult> {
  const targetOrder = dedupeActivityIds(options.targets.map(target => target.activity_id));
  const instructions = new Map(options.targets.map(target => [target.activity_id.trim(), target.instruction]));
  const { activities } = await inspectPeerActivities(ports, {
    includeArchived: true,
    activityIds: targetOrder,
    includeCloseoutCheck: options.mode === 'closeout',
  });
  const byRoot = new Map(activities.map(activity => [activity.rootId, activity]));
  const initialResults: PeerActivityOperationResult[] = [];
  const pendingTasks: PeerCoordinationTask[] = [];

  for (const targetRootId of targetOrder) {
    if (targetRootId === ports.callerRootId) {
      initialResults.push({ rootId: targetRootId, outcome: 'skipped', reason: 'self', blockers: [{ code: 'self' }] });
      continue;
    }
    const item = byRoot.get(targetRootId);
    if (!item) {
      initialResults.push({ rootId: targetRootId, outcome: 'skipped', reason: 'not_found', blockers: [{ code: 'not_found' }] });
      continue;
    }
    if (item.archived) {
      initialResults.push({
        rootId: targetRootId,
        title: item.title,
        outcome: options.mode === 'closeout' ? 'already_archived' : 'skipped',
        reason: 'already_archived',
        verifiedArchived: true,
        currentState: item.state,
      });
      continue;
    }
    if (item.closeoutInProgress) {
      initialResults.push({
        rootId: targetRootId,
        title: item.title,
        outcome: 'blocked',
        reason: 'closeout_in_progress',
        blockers: [{ code: 'closeout_in_progress' }],
        verifiedArchived: false,
        currentState: item.state,
      });
      continue;
    }
    if (options.mode === 'closeout' && item.closeoutCheck?.recommendedPath === 'blocked') {
      initialResults.push({
        rootId: targetRootId,
        title: item.title,
        outcome: 'blocked',
        reason: item.closeoutCheck.blockers[0]?.code ?? 'blocked',
        blockers: item.closeoutCheck.blockers,
        verifiedArchived: false,
        currentState: item.state,
      });
      continue;
    }
    pendingTasks.push({
      targetRootId,
      title: item.title,
      mode: options.mode,
      instruction: instructions.get(targetRootId),
    });
  }

  return options.startBatch({
    batchId: options.batchId,
    botId: ports.botId,
    parentSessionId: ports.parentSessionId,
    coordinatorRootId: ports.callerRootId,
    sourceInputId: options.sourceInputId,
    operation: options.mode,
    userRequestText: options.userRequestText,
    targetOrder,
    initialResults,
    pendingTasks,
  });
}

export async function enrichPeerBatchResultsFromDb(
  ports: Pick<PeerActivityRuntimePorts, 'db' | 'assertCurrent' | 'pending' | 'activityRunning' | 'parentSessionId' | 'botId' | 'clearedAt'>,
  batch: Pick<PeerCoordinationBatch, 'targetOrder' | 'results'>,
): Promise<PeerActivityOperationResult[]> {
  if (!batch.targetOrder.length) return [];
  const botScope = { botId: ports.botId, clearedAt: ports.clearedAt };
  const rows = await readAgentBotActivityInbox(
    ports.db,
    { sessionId: ports.parentSessionId, rootIds: [...batch.targetOrder] },
    botScope,
    [],
    ports.pending,
    ports.activityRunning,
  );
  ports.assertCurrent();
  const liveByRoot = new Map<string, AgentBotActivityItem>();
  for (const row of rows) liveByRoot.set(row.rootId, row);
  return orderedPeerBatchResults(batch).map(entry => {
    const live = liveByRoot.get(entry.rootId);
    if (!live) return entry;
    const verifiedArchived = live.archivedAt !== undefined;
    if (entry.outcome === 'closed' && !verifiedArchived) {
      return {
        ...entry,
        outcome: 'failed',
        reason: 'verification_failed',
        verifiedArchived: false,
        currentState: live.state,
      };
    }
    return {
      ...entry,
      title: entry.title ?? live.title,
      verifiedArchived,
      currentState: live.state,
    };
  });
}

export async function finalizePeerCoordinationBatchOnCoordinator(ports: {
  db: DbClient['drizzle'];
  client: DbClient;
  assertCurrent(): void;
  pending(sessionId: string): boolean;
  activityRunning(sessionId: string): boolean;
  waitForCoordinatorIdle(batch: PeerCoordinationBatch, signal: AbortSignal): Promise<void>;
  readCoordinatorClearedAt(batch: PeerCoordinationBatch): Promise<number | null | undefined>;
  runCoordinatorSummaryTurn(batch: PeerCoordinationBatch, prompt: string, signal: AbortSignal): Promise<string>;
  publishUnifiedReply(batch: PeerCoordinationBatch, publicationId: string, text: string, attentionOnly: boolean): Promise<void>;
  onDelivered(batch: PeerCoordinationBatch, succeeded: boolean): Promise<void>;
  notifyBot(botId: string): void;
  fallbackText(): string;
}, batch: PeerCoordinationBatch, signal: AbortSignal): Promise<void> {
  await ports.waitForCoordinatorIdle(batch, signal);
  signal.throwIfAborted();
  if (batch.cancelled) return;
  const clearedAt = await ports.readCoordinatorClearedAt(batch);
  if (clearedAt === undefined || batch.cancelled) return;
  const enrichedResults = await enrichPeerBatchResultsFromDb({
    db: ports.db,
    assertCurrent: ports.assertCurrent,
    pending: ports.pending,
    activityRunning: ports.activityRunning,
    parentSessionId: batch.parentSessionId,
    botId: batch.botId,
    clearedAt,
  }, batch).catch(() => orderedPeerBatchResults(batch));
  if (batch.cancelled) return;
  const currentClearedAt = await ports.readCoordinatorClearedAt(batch);
  if (currentClearedAt === undefined || currentClearedAt !== clearedAt || batch.cancelled) return;
  const summary = summarizePeerBatchResults(enrichedResults);
  const prompt = formatPeerCoordinationSummaryPrompt({
    userRequestText: batch.userRequestText,
    operation: batch.operation,
    results: enrichedResults,
    summary,
  });
  const replyText = (await ports.runCoordinatorSummaryTurn(batch, prompt, signal)).trim();
  if (batch.cancelled) return;
  const finalClearedAt = await ports.readCoordinatorClearedAt(batch);
  if (finalClearedAt === undefined || finalClearedAt !== clearedAt || batch.cancelled) return;
  const finalText = replyText || ports.fallbackText();
  const publicationId = agentBotPublicationId(batch.coordinatorRootId, batch.batchId, 'coordination-summary');
  await ports.publishUnifiedReply(batch, publicationId, finalText, !replyText);
  const updated = await updateAgentBotInput(
    { db: ports.db, client: ports.client, assertCurrent: ports.assertCurrent },
    batch.parentSessionId,
    batch.sourceInputId,
    meta => {
      const target = parallelBuddyTarget(meta, batch.coordinatorRootId);
      if (!target || (target.state !== 'running' && target.state !== 'accepted')) return;
      return patchAgentBotTarget(meta, batch.coordinatorRootId, {
        state: replyText ? 'completed' : 'failed',
      });
    },
  );
  if (updated) await ports.onDelivered(batch, Boolean(replyText));
  ports.notifyBot(batch.botId);
}

export function buildPeerConsultationPrompt(input: {
  coordinatorTitle?: string;
  userRequestText: string;
  instruction: string;
  liveSnapshot?: unknown;
}): string {
  return [
    'Your coordinating peer activity asked for a read-only consultation.',
    'Answer concisely and accurately based strictly on your existing conversation history and the host-verified live snapshot provided below. Do not invoke tools, modify files, or publish directly to the main chat.',
    JSON.stringify({
      coordinatorTitle: input.coordinatorTitle,
      userRequest: input.userRequestText,
      instruction: input.instruction,
      ...(input.liveSnapshot !== undefined ? { liveSnapshot: input.liveSnapshot } : {}),
    }),
  ].join('\n');
}
