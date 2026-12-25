import { manualDecision, manualReviewPrompt, type ManualStage } from './agentBotManualCloseout.js';
import { resolutionFor, type CloseoutResource } from './agentBotCloseoutResources.js';
import { goalDispatchTarget, isGoalDispatch, type GoalTask, type GoalDispatchAction, type goalObjective } from './agentBotGoalContext.js';
import type { ProjectObservation } from './agentBotProjectFacts.js';
import { buildGoalLoopReview } from './agent-bot-rules/goalRules.js';
import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { messages, sessions } from '../localDb/schema.js';
import { agentBotDecisionObject, goalReportsReady } from './agentBotDecision.js';
import { duplexMetaJson, duplexRoot, duplexRootInput, duplexState, duplexSurface, duplexTargets, readAgentBotActivityRoot } from './agentBotLedger.js';

export const MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS = 3;
export const MAX_AGENT_BOT_GOAL_LOOP_RETRIES = 2;
export const MAX_AGENT_BOT_GOAL_LOOP_DECISION_FAILURES = 3;
export const MAX_AGENT_BOT_GOAL_LOOP_EVENTS = 32;

export type AgentBotGoalLoopRequirement = 'deliver' | 'closeout' | 'closeout_and_archive';
export type AgentBotGoalLoopState = 'waiting_delivery' | 'deciding' | 'closing' | 'waiting_system' | 'waiting_user' | 'satisfied' | 'cancelled';
export type AgentBotGoalLoopExecutionState = 'none' | 'pending' | 'delivered' | 'failed' | 'missing_receipt' | 'delivery_visibility_pending';
export type AgentBotGoalLoopAction = AgentBotGoalLoopRequirement | GoalDispatchAction | 'wait_user' | 'complete';
export type AgentBotGoalLoopEventKind = 'delivery' | 'failed' | 'interrupted' | 'missing_receipt' | 'delivery_visibility_pending'
  | 'delivery_result' | 'closeout_result' | 'retry_result' | 'requirement';

export interface AgentBotGoalLoopBlocker {
  code: string;
  sessionId?: string;
  detail?: string;
}

export interface AgentBotGoalLoopEvent {
  key: string;
  kind: AgentBotGoalLoopEventKind;
  at: number;
  summary?: string;
  outcome?: string;
  blockers?: AgentBotGoalLoopBlocker[];
  decision?: AgentBotGoalLoopAction;
}

export interface AgentBotGoalLoopProgress {
  phase: 'awaiting_delivery' | 'delivered' | 'execution_failed' | 'missing_receipt' | 'deciding' | 'closing' | 'waiting_system' | 'waiting_user' | 'satisfied';
  attempts: number;
  closeoutAttempts: number;
  retryAttempts: number;
  reservedRetry?: string;
  taskId?: string;
  lastOutcome?: string;
  summary?: string;
  decision?: AgentBotGoalLoopAction;
  reply?: string;
  decisionKey?: string;
  decisionEventKey?: string;
  blockers?: AgentBotGoalLoopBlocker[];
  failureCount?: number;
  lastError?: string;
  updatedAt: number;
}

export interface AgentBotGoalLoop {
  version: 1;
  rootId: string;
  sourceInputId: string;
  requirement: AgentBotGoalLoopRequirement;
  permissionMode: string | null;
  state: AgentBotGoalLoopState;
  progress: AgentBotGoalLoopProgress;
  events: AgentBotGoalLoopEvent[];
  createdAt: number;
  updatedAt: number;
}

export interface AgentBotGoalLoopExecution {
  activityId: string;
  sessionId: string;
  title: string;
  phase: string;
  revision: number;
  deliveryId?: string;
  project?: string | null;
  observation?: ProjectObservation;
  conclusion?: string;
  evidence?: string;
  uncertain?: boolean;
  deliveryPresent: boolean;
  deliveryVisible: boolean;
  busy: boolean;
}

export interface AgentBotGoalLoopFacts {
  rootId: string;
  sourceInputId: string;
  executions: AgentBotGoalLoopExecution[];
  executionState: AgentBotGoalLoopExecutionState;
  executionKey: string;
  goal?: string;
  requests?: string[];
  executionSummary?: string;
  targetState?: string;
  archived: boolean;
  busy: boolean;
  scheduledWait?: AgentBotGoalLoopBlocker;
  unroutedInputs: boolean;
  planMode: boolean;
  permissionMatches: boolean;
  canRetry: boolean;
  retryTarget?: GoalTask;
  objective?: ReturnType<typeof goalObjective>;
  availableTasks?: GoalTask[];
  resources?: CloseoutResource[];
  resourceOwners?: GoalTask[];
  history?: { activityId: string; revision: number; title: string; phase: string; conclusion?: string; endedAt?: number }[];
  closeout?: {
    phase: string;
    failure?: string;
    goalStatus?: string;
    summary?: string;
    retainedNote?: string;
    items: { sessionId: string; state: string; reason?: string; resource?: string; title?: string }[];
  };
  closeoutBlockers: AgentBotGoalLoopBlocker[];
  intermediateStates: string[];
  deliveryEvidence?: string;
}

export type AgentBotGoalLoopCloseoutOutcome = {
  status: 'archived' | 'closed' | 'pending' | 'failed' | 'blocked' | 'dispatched';
  archived: boolean;
  summary?: string;
  blockers?: AgentBotGoalLoopBlocker[];
  notified?: boolean;
};

export type AgentBotGoalLoopRetryOutcome = {
  ok: boolean;
  summary?: string;
  blockers?: AgentBotGoalLoopBlocker[];
};

export type AgentBotGoalLoopDecision = {
  taskId?: string;
  action: AgentBotGoalLoopAction;
  summary: string;
  reply?: string;
};

export type AgentBotGoalLoopAuthorization =
  | { ok: true }
  | { ok: false; reason: string; intermediate: boolean; blocker?: AgentBotGoalLoopBlocker;
      blockers?: AgentBotGoalLoopBlocker[] };

export interface AgentBotGoalLoopOwner {
  db: DbClient['drizzle'];
  client: DbClient;
  assertCurrent(): void;
}

export interface AgentBotGoalLoopPorts {
  owner: AgentBotGoalLoopOwner;
  sessionId: string;
  now?: () => number;
  messages?: { routingWait?: string; systemWait?: string; verification: string; limit: string; retryFailed: string; changed?: string; failed?: string };
  facts(input: { rootId: string; loop: AgentBotGoalLoop }): Promise<AgentBotGoalLoopFacts>;
  review(input: { loop: AgentBotGoalLoop; facts: AgentBotGoalLoopFacts; signal: AbortSignal }): Promise<string>;
  deliver(input: { loop: AgentBotGoalLoop; facts: AgentBotGoalLoopFacts; reply: string; signal: AbortSignal }): Promise<void>;
  closeout(input: {
    loop: AgentBotGoalLoop;
    facts: AgentBotGoalLoopFacts;
    decision: AgentBotGoalLoopDecision;
    decisionKey: string;
    attempt: number;
    signal: AbortSignal;
  }): Promise<AgentBotGoalLoopCloseoutOutcome>;
  retry(input: { loop: AgentBotGoalLoop; facts: AgentBotGoalLoopFacts; signal: AbortSignal }): Promise<AgentBotGoalLoopRetryOutcome>;
  settlePrior?(loop: AgentBotGoalLoop): Promise<boolean>;
  settle?(loop: AgentBotGoalLoop): Promise<void>;
  publish(input: { loop: AgentBotGoalLoop; facts?: AgentBotGoalLoopFacts; key: string; text: string }): Promise<void>;
  signal: AbortSignal;
  warn?(error: unknown): void;
}

const INTERMEDIATE_BLOCKERS = new Set([
  'recycle', 'window_unready', 'unarchived', 'runtime', 'changed', 'pending',
  'delivery_visibility_pending', 'stale_continuation', 'stale_closeout_receipt', 'stale_receipt_version',
  'closeout_continuation_active', 'closeout_failed', 'archive_failed', 'inspection', 'closeout_required',
]);

export function isIntermediateAgentBotGoalLoopBlocker(code: string): boolean {
  return INTERMEDIATE_BLOCKERS.has(code);
}

export function classifyAgentBotGoalLoopBlockers(blockers: readonly AgentBotGoalLoopBlocker[]) {
  const intermediate = blockers.filter(blocker => isIntermediateAgentBotGoalLoopBlocker(blocker.code));
  const real = blockers.filter(blocker => !isIntermediateAgentBotGoalLoopBlocker(blocker.code));
  return { intermediate, real };
}

function goalLoopMetadataPath(rootId: string) {
  return /^activity-[a-f0-9]{40}$/.test(rootId)
    ? `$.agentBotGoalLoopByRoot."${rootId}"` : '$.agentBotGoalLoop';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readGoalLoopValue(value: Record<string, unknown>, rootId: string): AgentBotGoalLoop | undefined {
  const byRoot = isRecord(value.agentBotGoalLoopByRoot) ? value.agentBotGoalLoopByRoot[rootId] : undefined;
  const raw = byRoot ?? value.agentBotGoalLoop;
  if (!isRecord(raw) || raw.version !== 1 || raw.rootId !== rootId) return undefined;
  if (raw.requirement !== 'deliver' && raw.requirement !== 'closeout' && raw.requirement !== 'closeout_and_archive') return undefined;
  if (!['waiting_delivery', 'deciding', 'closing', 'waiting_system', 'waiting_user', 'satisfied', 'cancelled'].includes(raw.state as string)) return undefined;
  if (typeof raw.sourceInputId !== 'string' || !raw.sourceInputId) return undefined;
  if (!isRecord(raw.progress) || !Array.isArray(raw.events)) return undefined;
  return raw as unknown as AgentBotGoalLoop;
}

export function readAgentBotGoalLoopFromMeta(meta: unknown, rootId: string): AgentBotGoalLoop | undefined {
  try {
    const value = typeof meta === 'string' ? JSON.parse(meta) : meta;
    return isRecord(value) ? readGoalLoopValue(value, rootId) : undefined;
  } catch {
    return undefined;
  }
}

export function readAgentBotGoalLoopsFromMeta(meta: unknown): AgentBotGoalLoop[] {
  try {
    const value = typeof meta === 'string' ? JSON.parse(meta) : meta;
    if (!isRecord(value)) return [];
    const candidates: AgentBotGoalLoop[] = [];
    const direct = isRecord(value.agentBotGoalLoop)
      ? readGoalLoopValue(value, String(value.agentBotGoalLoop.rootId ?? '')) : undefined;
    if (direct) candidates.push(direct);
    if (isRecord(value.agentBotGoalLoopByRoot)) {
      for (const [rootId, item] of Object.entries(value.agentBotGoalLoopByRoot)) {
        const loop = readGoalLoopValue({ agentBotGoalLoop: item }, rootId);
        if (loop) candidates.push(loop);
      }
    }
    return candidates;
  } catch {
    return [];
  }
}

export async function readAgentBotGoalLoop(owner: Pick<AgentBotGoalLoopOwner, 'db' | 'assertCurrent'>, sessionId: string,
  rootId: string): Promise<AgentBotGoalLoop | undefined> {
  const root = await readAgentBotActivityRoot(owner.db, sessionId, rootId);
  owner.assertCurrent();
  return root ? readAgentBotGoalLoopFromMeta(root.agentMeta, rootId) : undefined;
}

export async function writeAgentBotGoalLoop(owner: AgentBotGoalLoopOwner, sessionId: string, rootId: string,
  loop: AgentBotGoalLoop, requireActiveSource = false): Promise<boolean> {
  const path = goalLoopMetadataPath(rootId);
  const [row] = await drizzleForWrite(owner.client, owner.assertCurrent).update(messages)
    .set({ agentMeta: sql`json_set(${duplexMetaJson}, ${path}, json(${JSON.stringify(loop)}))` })
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'),
      isNull(messages.rewindAt), duplexSurface,
      requireActiveSource ? sql`json_extract(${duplexMetaJson}, ${path + '.sourceInputId'}) = ${loop.sourceInputId}
        and json_extract(${duplexMetaJson}, ${path + '.state'}) not in ('satisfied', 'cancelled')` : undefined,
      sql`exists (select 1 from ${duplexTargets} where ${duplexRoot} = ${rootId} and ${duplexRootInput} = ${messages.clientId} and ${duplexState} <> 'accepted')`,
      sql`exists (select 1 from ${sessions} where ${sessions.id} = ${messages.sessionId}
        and ${sessions.status} = 'active'
        and (${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt}))`))
    .returning({ id: messages.id });
  owner.assertCurrent();
  return Boolean(row);
}

export function createAgentBotGoalLoop(input: {
  rootId: string;
  sourceInputId: string;
  requirement: AgentBotGoalLoopRequirement;
  permissionMode: string | null;
  now?: number;
}): AgentBotGoalLoop {
  const at = input.now ?? Date.now();
  return {
    version: 1,
    rootId: input.rootId,
    sourceInputId: input.sourceInputId,
    requirement: input.requirement,
    permissionMode: input.permissionMode,
    state: 'waiting_delivery',
    progress: { phase: 'awaiting_delivery', attempts: 0, closeoutAttempts: 0, retryAttempts: 0, updatedAt: at },
    events: [],
    createdAt: at,
    updatedAt: at,
  };
}

export async function ensureAgentBotGoalLoop(owner: AgentBotGoalLoopOwner, input: {
  sessionId: string;
  rootId: string;
  sourceInputId: string;
  requirement: AgentBotGoalLoopRequirement;
  permissionMode: string | null;
  now?: number;
}): Promise<AgentBotGoalLoop | undefined> {
  const existing = await readAgentBotGoalLoop(owner, input.sessionId, input.rootId);
  if (existing && existing.sourceInputId === input.sourceInputId) {
    if (existing.state === 'satisfied' || existing.state === 'cancelled') return existing;
    if (existing.requirement === input.requirement && existing.permissionMode === input.permissionMode) return existing;
    const updated: AgentBotGoalLoop = { ...existing, requirement: input.requirement,
      permissionMode: input.permissionMode, updatedAt: input.now ?? Date.now() };
    return await writeAgentBotGoalLoop(owner, input.sessionId, input.rootId, updated) ? updated : existing;
  }
  const loop = createAgentBotGoalLoop(input);
  if (!await writeAgentBotGoalLoop(owner, input.sessionId, input.rootId, loop)) return existing;
  return loop;
}

export async function cancelAgentBotGoalLoop(owner: AgentBotGoalLoopOwner, sessionId: string,
  rootId: string, summary?: string): Promise<AgentBotGoalLoop | undefined> {
  const loop = await readAgentBotGoalLoop(owner, sessionId, rootId);
  if (!loop || loop.state === 'satisfied' || loop.state === 'cancelled') return loop;
  const at = Date.now();
  const updated: AgentBotGoalLoop = { ...loop, state: 'cancelled', updatedAt: at,
    progress: { ...loop.progress, phase: 'waiting_user', summary: summary ?? loop.progress.summary, updatedAt: at } };
  return await writeAgentBotGoalLoop(owner, sessionId, rootId, updated) ? updated : loop;
}

export async function listOpenAgentBotGoalLoops(db: AgentBotGoalLoopOwner['db']): Promise<{ sessionId: string; rootId: string; loop: AgentBotGoalLoop }[]> {
  const rows = await db.select({ sessionId: messages.sessionId, clientId: messages.clientId, meta: messages.agentMeta })
    .from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(eq(messages.role, 'user'), isNull(messages.rewindAt), eq(sessions.status, 'active'),
      sql`(${sessions.clearedAt} is null or ${messages.createdAt} > ${sessions.clearedAt})`, duplexSurface,
      sql`(json_extract(${duplexMetaJson}, '$.agentBotGoalLoop') is not null
        or json_extract(${duplexMetaJson}, '$.agentBotGoalLoopByRoot') is not null)`));
  const result: { sessionId: string; rootId: string; loop: AgentBotGoalLoop }[] = [];
  for (const row of rows) {
    for (const loop of readAgentBotGoalLoopsFromMeta(row.meta)) {
      if (loop.state === 'satisfied' || loop.state === 'cancelled') continue;
      result.push({ sessionId: row.sessionId, rootId: loop.rootId, loop });
    }
  }
  return result;
}

export function appendAgentBotGoalLoopEvent(loop: AgentBotGoalLoop, event: AgentBotGoalLoopEvent): {
  loop: AgentBotGoalLoop; duplicate: boolean;
} {
  if (loop.events.some(item => item.key === event.key)) return { loop, duplicate: true };
  const events = [...loop.events, event].slice(-MAX_AGENT_BOT_GOAL_LOOP_EVENTS);
  return { loop: { ...loop, events, updatedAt: event.at }, duplicate: false };
}

export function goalExecutionState(executions: readonly AgentBotGoalLoopExecution[], processing: boolean): AgentBotGoalLoopExecutionState {
  if (processing || executions.some(entry => ['queued', 'working', 'retrying', 'waiting', 'verifying'].includes(entry.phase)
    || (entry.phase === 'reviewing' && entry.busy))) return 'pending';
  if (!executions.length) return 'none';
  if (executions.some(entry => entry.phase === 'failed')) return 'failed';
  if (executions.some(entry => entry.phase !== 'completed' || !entry.deliveryPresent)) return 'missing_receipt';
  return executions.every(entry => entry.deliveryVisible) ? 'delivered' : 'delivery_visibility_pending';
}

export function goalLoopExecutionKey(input: {
  sourceInputId: string;
  executionState: AgentBotGoalLoopExecutionState;
  executions: readonly AgentBotGoalLoopExecution[];
  history?: AgentBotGoalLoopFacts['history'];
  targetState?: string;
}): string {
  return createHash('sha256').update(JSON.stringify([
    ...(input.history?.length ? [input.history.map(entry => [entry.activityId, entry.revision, entry.endedAt]).sort()] : []),
    input.sourceInputId, input.executionState, input.executions.length ? '' : input.targetState ?? '',
    input.executions.map(entry => [entry.activityId, entry.sessionId, entry.revision, entry.phase,
      entry.deliveryId ?? '', entry.deliveryPresent, entry.deliveryVisible,
      entry.uncertain, entry.conclusion, entry.evidence]).sort(([a], [b]) => String(a).localeCompare(String(b))),
  ])).digest('hex').slice(0, 24);
}

export function sameGoalDecisionFacts(before: AgentBotGoalLoopFacts, after: AgentBotGoalLoopFacts): boolean {
  return before.rootId === after.rootId && before.sourceInputId === after.sourceInputId
    && before.executionKey === after.executionKey && before.executionState === after.executionState
    && before.archived === after.archived && before.permissionMatches === after.permissionMatches
    && before.planMode === after.planMode && before.unroutedInputs === after.unroutedInputs
    && JSON.stringify(before.scheduledWait) === JSON.stringify(after.scheduledWait)
    && before.busy === after.busy && before.canRetry === after.canRetry
    && before.targetState === after.targetState && before.goal === after.goal
    && JSON.stringify(before.requests) === JSON.stringify(after.requests)
    && JSON.stringify(before.objective) === JSON.stringify(after.objective)
    && JSON.stringify(before.resourceOwners) === JSON.stringify(after.resourceOwners)
    && JSON.stringify(before.resources) === JSON.stringify(after.resources)
    && JSON.stringify(before.availableTasks) === JSON.stringify(after.availableTasks)
    && JSON.stringify(before.executions.map(entry => entry.observation)) === JSON.stringify(after.executions.map(entry => entry.observation))
    && JSON.stringify(before.retryTarget) === JSON.stringify(after.retryTarget);
}

export function deriveAgentBotGoalLoopEvent(loop: AgentBotGoalLoop, facts: AgentBotGoalLoopFacts,
  now = Date.now()): AgentBotGoalLoopEvent | undefined {
  const kind = facts.executionState === 'delivered' ? 'delivery'
    : facts.executionState === 'failed' ? 'failed'
      : facts.executionState === 'missing_receipt' ? 'missing_receipt'
        : facts.executionState === 'delivery_visibility_pending' ? 'delivery_visibility_pending' : undefined;
  if (!kind) return undefined;
  const key = `${kind}:${facts.executionKey}`;
  if (loop.events.some(event => event.key === key)) return undefined;
  return {
    key,
    kind,
    at: now,
    ...(facts.executionSummary ? { summary: facts.executionSummary } : {}),
  };
}

export function goalLoopReviewPrompt(loop: AgentBotGoalLoop, facts: AgentBotGoalLoopFacts) {
  return buildGoalLoopReview(loop, facts, Math.max(0, MAX_AGENT_BOT_GOAL_LOOP_RETRIES - loop.progress.retryAttempts));
}

export function readAgentBotGoalLoopDecision(raw: string): AgentBotGoalLoopDecision {
  const value = agentBotDecisionObject(raw);
  const keys = Object.keys(value);
  if (keys.some(key => !['action', 'summary', 'reply', 'taskId'].includes(key))) throw new Error('Invalid goal loop decision.');
  const action = value.action;
  const summary = typeof value.summary === 'string' ? value.summary.trim() : '';
  if (!['deliver', 'closeout_and_archive', 'closeout', 'retry', 'advance', 'verify', 'resolve', 'wait_user', 'complete'].includes(action as string)
    || !summary || summary.length > 300) throw new Error('Invalid goal loop decision.');
  const taskId = value.taskId;
  if (isGoalDispatch(String(action)) && action !== 'retry') {
    if (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 256) throw new Error('Missing goal task.');
  } else if (taskId !== undefined) throw new Error('Unexpected goal task.');
  const reply = value.reply;
  if (action === 'deliver' && reply === undefined) throw new Error('Missing goal delivery.');
  if (reply !== undefined && (typeof reply !== 'string' || !reply.trim() || reply.length > 8000 || /```cindy-actions/i.test(reply)
    || (action !== 'deliver' && action !== 'closeout' && action !== 'closeout_and_archive'))) throw new Error('Invalid goal delivery.');
  return { action: action as AgentBotGoalLoopAction, summary, ...(typeof taskId === 'string' && { taskId }), ...(typeof reply === 'string' && { reply: reply.trim() }) };
}

export function hasGoalVerification(execution: AgentBotGoalLoopExecution): boolean {
  return execution.phase === 'completed' && execution.deliveryPresent && execution.deliveryVisible
    && !execution.uncertain && Boolean(execution.conclusion?.trim() && execution.evidence?.trim());
}

export function goalLoopRetryTarget(executions: AgentBotGoalLoopExecution[], eligible: ReadonlySet<string>) {
  const candidates = executions.filter(entry => eligible.has(entry.activityId));
  return candidates.find(entry => !hasGoalVerification(entry)) ?? candidates.at(-1);
}

function deliveredExecutionFacts(facts: AgentBotGoalLoopFacts): boolean {
  return goalReportsReady(facts.executions.map(entry => ({
    phase: entry.phase, confirmed: entry.deliveryPresent && entry.deliveryVisible && !entry.uncertain,
    conclusion: entry.conclusion, evidence: entry.evidence,
  })));
}

function isTransientCloseoutBlocker(blocker: AgentBotGoalLoopBlocker): boolean {
  return blocker.code === 'runtime' || blocker.code === 'busy';
}

function realFactsBlockers(facts: AgentBotGoalLoopFacts): AgentBotGoalLoopBlocker[] {
  const blockers: AgentBotGoalLoopBlocker[] = [];
  if (facts.busy) blockers.push({ code: 'busy' });
  if (facts.unroutedInputs) blockers.push({ code: 'unrouted_input' });
  if (facts.planMode) blockers.push({ code: 'plan_mode' });
  if (!facts.permissionMatches) blockers.push({ code: 'permission_changed' });
  for (const blocker of facts.closeoutBlockers) {
    if (!isIntermediateAgentBotGoalLoopBlocker(blocker.code)) blockers.push(blocker);
  }
  return blockers;
}

export function authorizeAgentBotGoalLoopDecision(loop: AgentBotGoalLoop, decision: AgentBotGoalLoopDecision,
  facts: AgentBotGoalLoopFacts): AgentBotGoalLoopAuthorization {
  if (decision.action === 'wait_user') return { ok: true };
  if (decision.action === 'complete') {
    const satisfied = facts.archived || (loop.requirement === 'closeout'
      && facts.closeout?.phase === 'completed' && facts.closeout.goalStatus !== 'incomplete');
    return satisfied ? { ok: true } : { ok: false, reason: 'not_satisfied', intermediate: false };
  }
  const closeoutAction = decision.action === 'closeout' || decision.action === 'closeout_and_archive';
  const deliveredExecution = deliveredExecutionFacts(facts);
  const retryBudget = loop.progress.closeoutAttempts < MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS;
  const transientRetry = closeoutAction && deliveredExecution && retryBudget;
  const real = realFactsBlockers(facts).filter(blocker =>
    !(transientRetry && isTransientCloseoutBlocker(blocker)));
  if (real.length && !isGoalDispatch(decision.action)) {
    return { ok: false, reason: real[0]!.code, intermediate: false, blocker: real[0], blockers: real };
  }
  if (isGoalDispatch(decision.action)) {
    if (decision.action === 'resolve' && (loop.requirement === 'deliver' || !deliveredExecution
      || facts.archived || facts.scheduledWait || !resolutionFor(facts.resources, goalDispatchTarget(decision, facts)))) {
      return { ok: false, reason: 'retry_scope_changed', intermediate: false };
    }
    if (decision.action !== 'retry' && !goalDispatchTarget(decision, facts)) {
      return { ok: false, reason: 'retry_scope_changed', intermediate: false };
    }
    if (facts.busy) return { ok: false, reason: 'busy', intermediate: false, blocker: { code: 'busy' } };
    if (facts.unroutedInputs) return { ok: false, reason: 'unrouted_input', intermediate: false, blocker: { code: 'unrouted_input' } };
    if (facts.planMode || !facts.permissionMatches) {
      return { ok: false, reason: facts.planMode ? 'plan_mode' : 'permission_changed', intermediate: false };
    }
    if (!facts.canRetry || !['failed', 'missing_receipt', 'delivered'].includes(facts.executionState)) {
      return { ok: false, reason: 'retry_unavailable', intermediate: false };
    }
    if (loop.progress.retryAttempts >= MAX_AGENT_BOT_GOAL_LOOP_RETRIES
      && !(loop.progress.reservedRetry && loop.progress.reservedRetry === loop.progress.decisionKey)) {
      return { ok: false, reason: 'retry_limit', intermediate: false };
    }
    return { ok: true };
  }
  if (decision.action !== loop.requirement) {
    return { ok: false, reason: 'requirement_mismatch', intermediate: false };
  }
  if (facts.executionState === 'delivery_visibility_pending') {
    return { ok: false, reason: 'delivery_visibility_pending', intermediate: true,
      blocker: { code: 'delivery_visibility_pending' } };
  }
  if (facts.executionState === 'delivered' && !deliveredExecution) {
    return { ok: false, reason: 'verification_missing', intermediate: false };
  }
  if (facts.executionState !== 'delivered') {
    const retryableArchiveFailure = facts.executionState === 'failed' && transientRetry;
    if (!retryableArchiveFailure) {
      const code = facts.executionState === 'missing_receipt' ? 'missing_delivery'
        : facts.executionState === 'failed' ? 'execution_failed' : 'delivery';
      return { ok: false, reason: code, intermediate: false, blocker: { code } };
    }
  }
  return { ok: true };
}

function closeoutSatisfied(loop: AgentBotGoalLoop, facts: AgentBotGoalLoopFacts) {
  if (facts.archived) return true;
  if (loop.requirement === 'closeout') {
    return facts.closeout?.phase === 'completed' && facts.closeout.goalStatus !== 'incomplete';
  }
  return false;
}

function isSystemWaitBlocker({ code }: AgentBotGoalLoopBlocker) {
  return code === 'busy' || code === 'automation' || code === 'window_unready' || code === 'unrouted_input';
}

export function isRecoverableSystemWait(loop: AgentBotGoalLoop): boolean {
  const { decision, blockers, decisionEventKey } = loop.progress;
  return (loop.state === 'waiting_system' || loop.state === 'waiting_user')
    && (decision === 'closeout' || decision === 'closeout_and_archive') && decision === loop.requirement
    && Boolean(decisionEventKey?.startsWith('delivery:') && blockers?.length
      && blockers.every(isSystemWaitBlocker));
}

function canResumeCloseout(loop: AgentBotGoalLoop, facts: AgentBotGoalLoopFacts) {
  const { decision, blockers, closeoutAttempts } = loop.progress;
  if (decision !== 'closeout' && decision !== 'closeout_and_archive') return false;
  if (!blockers?.length || closeoutAttempts >= MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS
    || facts.busy || !deliveredExecutionFacts(facts)) return false;
  if (!blockers.every(({ code }) => isIntermediateAgentBotGoalLoopBlocker(code)
    || code === 'execution_failed' || code === 'busy' || code === 'unrouted_input')) return false;
  return authorizeAgentBotGoalLoopDecision(loop, { action: decision, summary: '' }, facts).ok;
}

export function createAgentBotGoalLoopRuntime(ports: AgentBotGoalLoopPorts) {
  const { owner, sessionId } = ports;
  const now = ports.now ?? (() => Date.now());
  const jobs = new Map<string, Promise<void>>();
  const dirty = new Set<string>();
  const scheduled = new Set<string>();
  const waitingForIdle = new Map<string, string[]>();
  class SupersededGoal extends Error {}
  const keyFor = (rootId: string) => JSON.stringify([sessionId, rootId]);

  async function save(loop: AgentBotGoalLoop): Promise<AgentBotGoalLoop> {
    if (!await writeAgentBotGoalLoop(owner, sessionId, loop.rootId, loop, true)) throw new SupersededGoal();
    return loop;
  }

  async function ensureFromRoot(rootId: string): Promise<AgentBotGoalLoop | undefined> {
    const root = await readAgentBotActivityRoot(owner.db, sessionId, rootId);
    owner.assertCurrent();
    if (!root?.target.afterDelivery) return undefined;
    return await ensureAgentBotGoalLoop(owner, {
      sessionId, rootId, sourceInputId: root.clientId,
      requirement: root.target.afterDelivery,
      permissionMode: root.target.afterDeliveryPermission ?? null,
      now: now(),
    });
  }

  async function publishWait(loop: AgentBotGoalLoop, facts: AgentBotGoalLoopFacts | undefined, key: string, text: string) {
    try {
      if (facts && !sameGoalDecisionFacts(facts, await ports.facts({ rootId: loop.rootId, loop }))) {
        scheduleDelayed(loop.rootId, 0);
        return;
      }
      await ports.publish({ loop, facts, key, text });
    } catch (error) {
      if (!ports.signal.aborted) ports.warn?.(error);
    }
  }

  async function satisfy(loop: AgentBotGoalLoop, facts: AgentBotGoalLoopFacts, summary?: string) {
    const at = now();
    await ports.settle?.(loop);
    const outcome = facts.archived ? 'archived' : loop.requirement === 'deliver' ? 'delivered' : 'closed';
    const key = `satisfied:${outcome}`;
    const events = loop.events.some(event => event.key === key) ? loop.events : [...loop.events, {
      key, kind: outcome === 'delivered' ? 'delivery_result' as const : 'closeout_result' as const, at,
      outcome, ...(summary && { summary }),
    }].slice(-MAX_AGENT_BOT_GOAL_LOOP_EVENTS);
    return await save({
      ...loop, state: 'satisfied', updatedAt: at, events,
      progress: { ...loop.progress, phase: 'satisfied', summary: summary ?? loop.progress.summary,
        failureCount: undefined, lastError: undefined, updatedAt: at },
    });
  }

  async function waitForSystem(loop: AgentBotGoalLoop, facts: AgentBotGoalLoopFacts,
    blockers: AgentBotGoalLoopBlocker[]): Promise<AgentBotGoalLoop> {
    waitingForIdle.set(loop.rootId, [sessionId, ...facts.executions.map(entry => entry.sessionId)]);
    if (loop.state === 'waiting_system' && JSON.stringify(loop.progress.blockers) === JSON.stringify(blockers)) return loop;
    const at = now();
    const waiting = await save({ ...loop, state: 'waiting_system', updatedAt: at,
      progress: { ...loop.progress, phase: 'waiting_system', blockers, updatedAt: at } });
    const text = (blockers.some(entry => entry.code === 'unrouted_input') ? ports.messages?.routingWait : facts.scheduledWait?.detail)
      ?? ports.messages?.systemWait ?? 'Waiting for background work. Closeout will resume automatically.';
    await publishWait(waiting, facts, `agent-bot-goal-loop:${loop.rootId}:${loop.progress.decisionKey}:system-wait`, text);
    return waiting;
  }

  async function handleCloseoutFailure(loop: AgentBotGoalLoop, facts: AgentBotGoalLoopFacts,
    outcome: AgentBotGoalLoopCloseoutOutcome, decisionKey: string): Promise<AgentBotGoalLoop> {
    const at = now();
    const blockers = outcome.blockers?.length ? outcome.blockers
      : [{ code: outcome.status === 'blocked' ? 'blocked' : 'closeout_failed' }];
    const { real } = classifyAgentBotGoalLoopBlockers(blockers);
    const deliveredExecution = deliveredExecutionFacts(facts);
    if (deliveredExecution && blockers.every(isSystemWaitBlocker)) {
      return waitForSystem(loop, facts, blockers);
    }
    const blockingReal = real.filter(blocker => !deliveredExecution || !isTransientCloseoutBlocker(blocker));
    const attempts = loop.progress.closeoutAttempts + (blockingReal.length ? 0 : 1);
    const retryable = blockingReal.length === 0 && attempts < MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS;
    const summary = outcome.summary?.trim() || ports.messages?.retryFailed || 'Closeout paused. Check the task and retry.';
    const event: AgentBotGoalLoopEvent = {
      key: `closeout_result:${decisionKey}:${attempts}`, kind: 'closeout_result', at, outcome: retryable ? 'retryable' : 'blocked',
      summary, blockers, decision: loop.progress.decision,
    };
    const nextEvents = [...loop.events, event].slice(-MAX_AGENT_BOT_GOAL_LOOP_EVENTS);
    const ownedBlocker = blockers.some(blocker => blocker.sessionId && facts.availableTasks?.some(
      task => task.sessionId === blocker.sessionId));
    if (!retryable && ownedBlocker && deliveredExecution && facts.canRetry
      && loop.progress.retryAttempts < MAX_AGENT_BOT_GOAL_LOOP_RETRIES
      && !loop.events.some(previous => previous.kind === 'closeout_result' && previous.outcome === 'blocked'
        && previous.key.startsWith('closeout_result:' + loop.progress.decisionEventKey + ':'))) {
      const reassess = await save({ ...loop, state: 'deciding', updatedAt: at, events: nextEvents,
        progress: { ...loop.progress, phase: 'deciding', decision: undefined, decisionKey: undefined,
          decisionEventKey: undefined, blockers, summary, updatedAt: at } });
      scheduleDelayed(loop.rootId, 0);
      return reassess;
    }
    if (retryable) {
      const next: AgentBotGoalLoop = { ...loop, state: 'closing', updatedAt: at, events: nextEvents,
        progress: { ...loop.progress, phase: 'closing', closeoutAttempts: attempts, blockers, updatedAt: at } };
      const saved = await save(next);
      scheduleDelayed(loop.rootId, Math.min(30_000, 1_000 * attempts));
      return saved;
    }
    const next: AgentBotGoalLoop = { ...loop, state: 'waiting_user', updatedAt: at, events: nextEvents,
      progress: { ...loop.progress, phase: 'waiting_user', closeoutAttempts: attempts, blockers, summary,
        decisionEventKey: loop.progress.decisionEventKey, updatedAt: at } };
    const saved = await save(next);
    if (!outcome.notified) {
      await publishWait(saved, facts, `agent-bot-goal-loop:${loop.rootId}:${decisionKey}:blocked`, summary);
    }
    return saved;
  }

  async function decideAndAct(loop: AgentBotGoalLoop, facts: AgentBotGoalLoopFacts,
    terminal: AgentBotGoalLoopEvent, signal: AbortSignal): Promise<AgentBotGoalLoop> {
    const decisionKeyBase = terminal.key;
    let current = loop;
    let decision = current.progress.decisionKey === `${decisionKeyBase}:${current.progress.attempts}` ? current.progress.decision : undefined;
    if (!decision) {
      const raw = await ports.review({ loop: current, facts, signal });
      signal.throwIfAborted();
      const latest = await ports.facts({ rootId: loop.rootId, loop });
      signal.throwIfAborted();
      if (!sameGoalDecisionFacts(facts, latest)) {
        scheduleDelayed(loop.rootId, 0);
        return loop;
      }
      facts = latest;
      let parsed = readAgentBotGoalLoopDecision(raw);
      if (!isGoalDispatch(parsed.action) && parsed.action !== 'wait_user'
        && facts.executionState === 'delivered' && !facts.busy && !deliveredExecutionFacts(facts)) {
        const missing = facts.executions.filter(entry => !hasGoalVerification(entry)).map(entry => entry.title).join('、');
        parsed = { action: facts.canRetry ? 'retry' : 'wait_user',
          summary: [missing.slice(0, 160) || facts.goal?.slice(0, 160), ports.messages?.verification ?? 'Verification results missing. Continue?'].filter(Boolean).join(' · ') };
      }
      const attempts = current.progress.attempts + 1;
      const decisionKey = `${decisionKeyBase}:${attempts}`;
      const at = now();
      current = await save({
        ...current, state: 'deciding', updatedAt: at,
        progress: { ...current.progress, phase: 'deciding', attempts, decision: parsed.action, taskId: parsed.taskId, decisionKey,
          decisionEventKey: terminal.key, summary: parsed.summary, reply: parsed.reply, blockers: undefined,
          failureCount: undefined, lastError: undefined, updatedAt: at },
      });
      decision = parsed.action;
    }
    const decisionKey = current.progress.decisionKey ?? `${decisionKeyBase}:${current.progress.attempts}`;
    const parsed: AgentBotGoalLoopDecision = { action: decision, taskId: current.progress.taskId, summary: current.progress.summary ?? '', reply: current.progress.reply };
    const authorization = authorizeAgentBotGoalLoopDecision(current, parsed, facts);
    if (!authorization.ok) {
      if (decision === current.requirement && decision !== 'deliver' && deliveredExecutionFacts(facts)
        && authorization.blockers?.length && authorization.blockers.every(isSystemWaitBlocker)) {
        return waitForSystem(current, facts, authorization.blockers);
      }
      if (authorization.intermediate && current.progress.closeoutAttempts + 1 < MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS) {
        const at = now();
        const retryLoop = await save({
          ...current, state: 'deciding', updatedAt: at,
          progress: { ...current.progress, phase: 'deciding', blockers: [authorization.blocker ?? { code: authorization.reason }],
            closeoutAttempts: current.progress.closeoutAttempts + 1, updatedAt: at },
        });
        scheduleDelayed(current.rootId, 1_000 * retryLoop.progress.closeoutAttempts);
        return retryLoop;
      }
      const at = now();
      const summary = authorization.reason === 'retry_limit'
        ? [parsed.summary, ports.messages?.limit ?? 'Goal still incomplete after three reviews. Continue?'].join('\n')
        : current.progress.summary || authorization.reason;
      const waiting = await save({
        ...current, state: 'waiting_user', updatedAt: at,
        progress: { ...current.progress, phase: 'waiting_user', summary,
          blockers: authorization.blockers?.length ? authorization.blockers
            : [authorization.blocker ?? { code: authorization.reason }], updatedAt: at },
      });
      await publishWait(waiting, facts, `agent-bot-goal-loop:${current.rootId}:${decisionKey}:rejected:${authorization.reason}`, summary);
      return waiting;
    }
    if (parsed.action === 'wait_user') {
      const at = now();
      const waiting = await save({
        ...current, state: 'waiting_user', updatedAt: at,
        progress: { ...current.progress, phase: 'waiting_user', summary: parsed.summary, updatedAt: at },
      });
      await publishWait(waiting, facts, `agent-bot-goal-loop:${current.rootId}:${decisionKey}:wait`, parsed.summary);
      return waiting;
    }
    if (parsed.action === 'complete') return await satisfy(current, facts, parsed.summary);
    if (parsed.action === 'deliver') {
      if (!parsed.reply) throw new Error('Missing goal delivery.');
      await ports.deliver({ loop: current, facts, reply: parsed.reply, signal });
      signal.throwIfAborted();
      return await satisfy(current, facts, parsed.summary);
    }
    if (isGoalDispatch(parsed.action)) {
      const retryTarget = goalDispatchTarget(parsed, facts);
      const reserved = current.progress.reservedRetry === decisionKey ? current : await save({ ...current,
        progress: { ...current.progress, reservedRetry: decisionKey, retryAttempts: current.progress.retryAttempts + 1, updatedAt: now() } });
      const outcome = await ports.retry({ loop: reserved, facts: retryTarget ? { ...facts, retryTarget } : facts, signal });
      signal.throwIfAborted();
      const at = now();
      if (outcome.ok) {
        const retryEvent: AgentBotGoalLoopEvent = { key: `retry_result:${decisionKey}:${reserved.progress.retryAttempts}`,
          kind: 'retry_result', at, outcome: 'dispatched', ...(outcome.summary && { summary: outcome.summary }), decision: parsed.action };
        return await save({
          ...reserved, state: 'waiting_delivery', updatedAt: at,
          events: [...current.events, retryEvent].slice(-MAX_AGENT_BOT_GOAL_LOOP_EVENTS),
          progress: { ...reserved.progress, phase: 'awaiting_delivery', reservedRetry: undefined,
            summary: outcome.summary ?? parsed.summary, decisionKey: undefined, decisionEventKey: terminal.key, updatedAt: at },
        });
      }
      const summary = outcome.summary ?? [ports.messages?.retryFailed ?? 'Retry unavailable.', parsed.summary].join('\n');
      const waiting = await save({
        ...current, state: 'waiting_user', updatedAt: at,
        progress: { ...current.progress, phase: 'waiting_user', summary,
          blockers: outcome.blockers?.length ? outcome.blockers : [{ code: 'retry_failed' }], updatedAt: at },
      });
      await publishWait(waiting, facts, `agent-bot-goal-loop:${current.rootId}:${decisionKey}:retry-failed`, summary);
      return waiting;
    }
    const at = now();
    if (facts.scheduledWait || facts.busy) {
      return waitForSystem(current, facts, [facts.scheduledWait ?? { code: 'busy' }]);
    }
    const attempt = current.progress.closeoutAttempts;
    const closing = await save({
      ...current, state: 'closing', updatedAt: at,
      progress: { ...current.progress, phase: 'closing', blockers: undefined, decision: parsed.action, taskId: parsed.taskId, decisionKey, updatedAt: at },
    });
    const outcome = await ports.closeout({ loop: closing, facts, decision: parsed, decisionKey, attempt, signal });
    signal.throwIfAborted();
    if (outcome.status === 'dispatched') return closing;
    const satisfied = loop.requirement === 'closeout'
      ? outcome.status === 'closed' || outcome.status === 'archived' || outcome.archived
      : outcome.status === 'archived' || outcome.archived;
    if (satisfied) {
      const archived = facts.archived || outcome.archived || outcome.status === 'archived';
      return await satisfy(closing, archived === facts.archived ? facts : { ...facts, archived }, outcome.summary);
    }
    return await handleCloseoutFailure(closing, facts, outcome, decisionKey);
  }

  const advanceLocks = new Map<string, Promise<void>>();

  function advance(rootId: string): Promise<void> {
    const key = keyFor(rootId);
    const previous = advanceLocks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => advanceOnce(rootId));
    const tracked = next.catch(() => undefined).finally(() => {
      if (advanceLocks.get(key) === tracked) advanceLocks.delete(key);
    });
    advanceLocks.set(key, tracked);
    return next;
  }

  async function advanceStep(rootId: string): Promise<void> {
    if (ports.signal.aborted) return;
    owner.assertCurrent();
    waitingForIdle.delete(rootId);
    let loop = await readAgentBotGoalLoop(owner, sessionId, rootId);
    if (!loop) loop = await ensureFromRoot(rootId);
    if (!loop || loop.state === 'satisfied' || loop.state === 'cancelled') return;
    if (!loop.sourceInputId) {
      const root = await readAgentBotActivityRoot(owner.db, sessionId, rootId);
      if (!root) return;
    }
    let facts = await ports.facts({ rootId, loop });
    owner.assertCurrent();
    if (ports.signal.aborted) return;
    if (closeoutSatisfied(loop, facts)) {
      await satisfy(loop, facts, facts.closeout?.summary);
      return;
    }
    if (facts.executionState === 'delivered' && deliveredExecutionFacts(facts)
      && !facts.busy && facts.permissionMatches && !facts.planMode && await ports.settlePrior?.(loop)) {
      const hadPendingInput = facts.unroutedInputs;
      facts = await ports.facts({ rootId, loop });
      owner.assertCurrent();
      if (ports.signal.aborted) return;
      if (loop.requirement !== 'deliver' && loop.state === 'waiting_user' && !facts.unroutedInputs
        && loop.progress.decisionEventKey === 'delivery:' + facts.executionKey
        && ((hadPendingInput && loop.progress.decision === 'wait_user' && !loop.progress.blockers?.length)
          || (loop.progress.decision === loop.requirement && loop.progress.blockers?.length
            && loop.progress.blockers.every(entry => entry.code === 'changed')))) {
        loop = await save({ ...loop, state: 'deciding', updatedAt: now(),
          progress: { ...loop.progress, phase: 'deciding', decision: undefined, decisionKey: undefined,
            decisionEventKey: undefined, blockers: undefined, summary: undefined, reply: undefined, closeoutAttempts: 0 } });
      }
    }
    if (facts.busy || facts.unroutedInputs) {
      waitingForIdle.set(rootId, [sessionId, ...facts.executions.map(entry => entry.sessionId)]);
      if (loop.requirement === 'deliver') return;
    }
    if (facts.executionState === 'pending' || facts.executionState === 'none') return;
    if (loop.state === 'waiting_user' && loop.progress.retryAttempts >= MAX_AGENT_BOT_GOAL_LOOP_RETRIES
      && (isGoalDispatch(loop.progress.decision ?? '') || loop.progress.decision === 'wait_user')) return;
    if (facts.busy && facts.executions.length && !deliveredExecutionFacts(facts)) return;
    if (loop.requirement !== 'deliver' && deliveredExecutionFacts(facts)
      && facts.resources?.some(resource => resource.state === 'busy') && !facts.planMode && facts.permissionMatches
      && (loop.state !== 'waiting_user' || isRecoverableSystemWait(loop))) {
      await waitForSystem(loop, facts, [{ code: 'busy' }]);
      scheduleDelayed(rootId, 30_000);
      return;
    }
    if (loop.state === 'waiting_system' && facts.resources?.length && !facts.busy && !facts.scheduledWait
      && !facts.unroutedInputs && loop.progress.decisionKey) {
      loop = await save({ ...loop, state: 'deciding', progress: { ...loop.progress, phase: 'deciding',
        decision: undefined, decisionKey: undefined, decisionEventKey: undefined, blockers: undefined } });
    }
    const observed = deriveAgentBotGoalLoopEvent(loop, facts, now());
    if (observed) {
      const appended = appendAgentBotGoalLoopEvent(loop, observed);
      if (!appended.duplicate) {
        const at = now();
        loop = await save({
          ...appended.loop, updatedAt: at,
          progress: { ...appended.loop.progress, updatedAt: at,
            lastOutcome: observed.kind, failureCount: undefined, lastError: undefined,
            ...(observed.summary ? { summary: observed.summary } : {}) },
        });
      }
    }
    const kind = facts.executionState === 'delivered' ? 'delivery' : facts.executionState;
    const terminal = loop.events.find(event => event.key === `${kind}:${facts.executionKey}`);
    if (!terminal) return;
    if (loop.state === 'waiting_user' && loop.progress.decision === loop.requirement
      && loop.progress.decisionEventKey && loop.progress.decisionEventKey !== terminal.key
      && deliveredExecutionFacts(facts) && !facts.planMode && facts.permissionMatches && !facts.unroutedInputs) {
      loop = await save({ ...loop, state: 'deciding', updatedAt: now(),
        progress: { ...loop.progress, phase: 'deciding', decisionKey: undefined, decision: undefined, reply: undefined,
          blockers: undefined, decisionEventKey: undefined, closeoutAttempts: 0 } });
    }
    if (loop.state === 'waiting_user' && isRecoverableSystemWait(loop)
      && loop.progress.decisionEventKey === terminal.key && deliveredExecutionFacts(facts)
      && facts.permissionMatches && !facts.planMode && !facts.unroutedInputs) {
      const prefix = 'closeout_result:' + loop.progress.decisionKey + ':';
      const spent = loop.events.filter(event => event.key.startsWith(prefix)
        && event.blockers?.length && !event.blockers.every(isSystemWaitBlocker)).length;
      loop = { ...loop, state: 'deciding', progress: { ...loop.progress, phase: 'deciding',
        summary: facts.executionSummary ?? loop.progress.summary, closeoutAttempts: spent } };
    }
    if (loop.progress.decisionEventKey === terminal.key) {
      if (loop.state === 'waiting_delivery') return;
      if (loop.state === 'waiting_user' && !canResumeCloseout(loop, facts)) return;
    }
    await decideAndAct(loop, facts, terminal, ports.signal);
  }

  async function recordAdvanceFailure(rootId: string, error: unknown) {
    const loop = await readAgentBotGoalLoop(owner, sessionId, rootId).catch(() => undefined);
    if (!loop || loop.state === 'satisfied' || loop.state === 'cancelled') return;
    const failures = (loop.progress.failureCount ?? 0) + 1;
    const at = now();
    const lastError = error instanceof Error ? error.message.slice(0, 160) : 'unknown';
    if (failures < MAX_AGENT_BOT_GOAL_LOOP_DECISION_FAILURES) {
      const updated = await save({ ...loop, updatedAt: at,
        progress: { ...loop.progress, failureCount: failures, lastError, updatedAt: at } }).catch(() => undefined);
      if (updated) scheduleDelayed(rootId, 2_000 * failures);
      return;
    }
    const terminal = [...loop.events].reverse().find(event => ['delivery', 'failed', 'interrupted', 'missing_receipt', 'delivery_visibility_pending'].includes(event.kind));
    const summary = lastError === 'Buddy activity delivery is no longer current.'
      ? ports.messages?.changed ?? 'The goal changed. Check the latest result before continuing.'
      : ports.messages?.failed ?? 'Could not verify the result. Please retry.';
    const shouldNotify = (loop.progress.failureCount ?? 0) < MAX_AGENT_BOT_GOAL_LOOP_DECISION_FAILURES;
    const escalated = await save({ ...loop, state: 'waiting_user', updatedAt: at,
      progress: { ...loop.progress, phase: 'waiting_user', failureCount: failures, lastError, summary,
        blockers: [{ code: 'decision_failed' }],
        ...(terminal && { decisionEventKey: terminal.key }), updatedAt: at } }).catch(() => undefined);
    if (!escalated || !shouldNotify) return;
    const facts = await ports.facts({ rootId, loop: escalated }).catch(() => undefined);
    if (!ports.signal.aborted) {
      await publishWait(escalated, facts, `agent-bot-goal-loop:${rootId}:decision-failed:${terminal?.key ?? 'no-event'}`, summary);
    }
  }

  async function advanceOnce(rootId: string): Promise<void> {
    if (ports.signal.aborted) return;
    try {
      await advanceStep(rootId);
    } catch (error) {
      if (ports.signal.aborted || error instanceof SupersededGoal) return;
      ports.warn?.(error);
      await recordAdvanceFailure(rootId, error);
    }
  }

  function schedule(rootId: string) {
    const key = keyFor(rootId);
    if (jobs.has(key)) { dirty.add(key); return; }
    const job = (async () => {
      do {
        dirty.delete(key);
        await advance(rootId);
      } while (dirty.has(key) && !ports.signal.aborted);
    })().catch(error => {
      if (!ports.signal.aborted) ports.warn?.(error);
    }).finally(() => { jobs.delete(key); });
    jobs.set(key, job);
  }

  function scheduleDelayed(rootId: string, delayMs: number) {
    if (scheduled.has(keyFor(rootId))) return;
    const key = keyFor(rootId);
    scheduled.add(key);
    const timer = setTimeout(() => {
      scheduled.delete(key);
      schedule(rootId);
    }, delayMs);
    timer.unref?.();
  }

  async function recordEvent(input: { rootId: string; event: AgentBotGoalLoopEvent }): Promise<boolean> {
    const loop = await readAgentBotGoalLoop(owner, sessionId, input.rootId);
    if (!loop || loop.state === 'satisfied' || loop.state === 'cancelled') return false;
    const appended = appendAgentBotGoalLoopEvent(loop, input.event);
    if (appended.duplicate) return false;
    await save(appended.loop);
    scheduleDelayed(input.rootId, 0);
    return true;
  }

  async function ensure(input: {
    rootId: string;
    sourceInputId: string;
    requirement: AgentBotGoalLoopRequirement;
    permissionMode: string | null;
  }) {
    return await ensureAgentBotGoalLoop(owner, { sessionId, ...input, now: now() });
  }

  async function recover() {
    const open = await listOpenAgentBotGoalLoops(owner.db);
    owner.assertCurrent();
    for (const entry of open) {
      if (entry.sessionId !== sessionId) continue;
      schedule(entry.rootId);
    }
  }

  function wakeIdle(session: string) {
    if (ports.signal.aborted) return;
    for (const [rootId, sessions] of waitingForIdle) {
      if (sessions.includes(session)) schedule(rootId);
    }
  }

  return { ensure, recordEvent, schedule, scheduleDelayed, advance, recover, wakeIdle, idle: () => Promise.all([...jobs.values()]) };
}

export const GOAL_RECEIPT_CHECK_MS = 60_000;

export async function reconcileWaitingGoalReceipts(owner: AgentBotGoalLoopOwner, ports: {
  now: number;
  busy(session: string): boolean;
  recover(eligible: (parent: string, root: string, inputs: readonly string[], child: string) => boolean): Promise<void>;
  schedule(parent: string, root: string): void;
}) {
  const needsReceipt = (loop: AgentBotGoalLoop) => loop.state === 'waiting_delivery'
    || (loop.state === 'waiting_user' && loop.progress.decision !== 'wait_user'
      && Boolean(loop.progress.blockers?.length)
      && loop.progress.blockers?.every(entry => entry.code === 'execution_failed' || entry.code === 'missing_receipt'));
  const open = await listOpenAgentBotGoalLoops(owner.db);
  owner.assertCurrent();
  for (const entry of open) {
    if (isRecoverableSystemWait(entry.loop) && !ports.busy(entry.sessionId)) ports.schedule(entry.sessionId, entry.rootId);
  }
  const waiting = open.filter(({ loop, sessionId }) =>
    needsReceipt(loop) && ports.now - loop.updatedAt >= GOAL_RECEIPT_CHECK_MS && !ports.busy(sessionId));
  owner.assertCurrent();
  if (!waiting.length) return;
  const sources = new Map(waiting.map(({ sessionId, rootId, loop }) =>
    [JSON.stringify([sessionId, rootId]), loop.sourceInputId]));
  await ports.recover((parent, root, inputs, child) => {
    const source = sources.get(JSON.stringify([parent, root]));
    return Boolean(source && inputs.includes(source) && !ports.busy(child) && !ports.busy(parent));
  });
  for (const { sessionId, rootId, loop } of waiting) {
    const latest = await readAgentBotGoalLoop(owner, sessionId, rootId);
    owner.assertCurrent();
    if (latest && needsReceipt(latest) && latest.sourceInputId === loop.sourceInputId && !ports.busy(sessionId)) {
      ports.schedule(sessionId, rootId);
    }
  }
}

export async function reviewManualGoalPhase(input: {
  stage: ManualStage;
  eligible: string[];
  loop?: AgentBotGoalLoop;
  readFacts(loop: AgentBotGoalLoop): Promise<AgentBotGoalLoopFacts>;
  review(prompt: string): Promise<string>;
  evidence: unknown;
}) {
  const { stage, eligible, loop } = input;
  const facts = loop && await input.readFacts(loop);
  if (facts && (facts.busy || facts.unroutedInputs || facts.archived || facts.planMode || facts.scheduledWait)) return;
  const raw = await input.review(manualReviewPrompt(stage, {
    priorRequirement: loop?.requirement, priorOutcome: loop?.progress.summary, eligible, facts, evidence: input.evidence,
  }));
  const decision = manualDecision(raw, eligible, stage);
  if (loop && facts && !sameGoalDecisionFacts(facts, await input.readFacts(loop))) return;
  if (decision.action === 'complete' && facts?.executions.some(task => !hasGoalVerification(task))) return;
  return decision;
}
