import { reviewRules } from './agent-bot-rules/goalRules.js';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostToolRun, LocalAgentRuntime } from '../local-agent/server.js';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { AgentBotDecisionProblem, type AgentBotAction, type AgentBotAuthority, type AgentBotControlGrant } from './agentBotDecision.js';
import { redactLocalPathText } from './coldPiRehydrationFailure.js';
import { AgentBotModelSwitchUnavailable, AgentBotRouterModelUnavailable, AgentBotRoutingUnavailable, type AgentBotRoutingRuntime } from './agentBotRoutingRuntime.js';
import type { AgentBotActivityIdentity, AgentBotReceiptSource, AgentBotContextTurnRef, AgentBotInputTarget, AgentBotRouteContext, AgentBotRoutingIssue, AgentBotTargetIntent, ParallelBuddyInput, ParallelBuddyMeta } from '../../shared/buddyParallelDm.js';
import type { AgentBotActivityArchiveResult, AgentBotActivityCloseout, AgentBotActivityItem } from '../../shared/agentBotActivities.js';
import type { GoalFollowUp } from './agentBotGoalFollowUpCore.js';
import type { AgentBotAttachmentMeta, AgentBotVisionImage } from './agentBotAttachments.js';

import {
  deriveActivityLifecycleStatus,
  summarizeActivityNote,
  type ActivityLifecycleStatus,
  type ActivityProjectSummary,
} from './agentBotActivityPolicy.js';

export type { ActivityLifecycleStatus, ActivityProjectSummary };
export type ActivityKind = 'question' | 'project';
export type AgentBotRoutingInput = ParallelBuddyInput & {
  receipt?: AgentBotReceiptSource;
  systemEvent?: ParallelBuddyMeta['systemEvent'];
};
type Input = AgentBotRoutingInput;

function agentBotFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return redactLocalPathText(redactSensitiveText(message)).replace(/\s+/g, ' ').trim().slice(0, 800);
}

export function agentBotMergedReplyInstruction(inputs: readonly (Input & { part?: string })[], lastInputId: string): string {
  if (inputs.length < 2 || inputs.at(-1)?.clientId !== lastInputId) return '';
  const earlier = inputs.slice(0, -1).map(({ text, part, attachmentNames }, index) => ({
    request: index + 1, inputId: inputs[index]!.clientId, text: part ?? text, ...(attachmentNames?.length && { attachmentNames }),
  }));
  return [
    reviewRules.merged,
    'Before a combined reply, call buddy_activity action=reply_scope. Use message_kind=chat for conversation, delivery for a verified result, progress for an update, question to ask, or attention for a blocker. Set input_ids to every covered input ID including this final input: ' + lastInputId,
    'Earlier requests in order: ' + JSON.stringify(earlier),
  ].join('\n');
}

export interface ActivitySummary {
  followUp?: AgentBotActivityItem['followUp'];
  description?: string;
  dispatchPending?: boolean;
  id: string;
  kind: ActivityKind;
  goal: string;
  status?: ActivityLifecycleStatus;
  pendingInputs: Array<{ id: string; text: string }>;
  pendingQuestions?: string[];
  conclusion?: string;
  projects?: ActivityProjectSummary[];
  closeoutInProgress?: boolean;
  closeoutPhase?: 'working' | 'pending' | 'ready';
  closeoutFailure?: AgentBotActivityCloseout['failure'];
  updatedAt?: number;
  createdAt?: number;
  collaborationId?: string;
}

export interface AgentBotRoutingTurn extends AgentBotContextTurnRef {
  ownerText: string;
  answerExcerpt?: string;
}

export interface AgentBotRoutingMessage {
  id: string;
  role: 'user' | 'assistant';
  position: number;
  text: string;
  rootIds: readonly string[];
  mainChatAnswer?: boolean;
  answersUserId?: string;
  quotable?: true;
  parts?: readonly { activityId: string; part?: string; conditions?: { start: number; end: number }[] }[];
  replyToClientId?: string;
  attachmentNames?: readonly string[];
  attachments?: readonly AgentBotAttachmentMeta[];
  confirmations?: readonly { id: string; activityId: string; action: AgentBotTargetIntent; retain?: boolean }[];
}

export type RouteTarget = ({ activityId: string; intent?: AgentBotTargetIntent } | { new: NonNullable<AgentBotInputTarget['new']> }) & {
  resumeFrom?: AgentBotInputTarget['resumeFrom'];
  goalUpdate?: AgentBotInputTarget['goalUpdate'];
  directSession?: AgentBotInputTarget['directSession'];
  instruction?: string;
  part?: string;
  sharedRequest?: true;
  assignment?: AgentBotInputTarget['assignment'];
  context?: AgentBotRouteContext;
  attachmentIds?: string[];
  attachmentSources?: Record<string, string>;
  useQuote?: boolean;
  keepOpen?: true;
  retainAfterReport?: true;
  afterDelivery?: AgentBotInputTarget['afterDelivery'];
} & AgentBotActivityIdentity & AgentBotAuthority;

export interface AgentBotActionFailure {
  tool: string;
  goalId?: string;
  taskId?: string;
  errorCode: string;
  reason: string;
}

export interface RouteNotice {
  needsDecision?: true;
  followUps?: GoalFollowUp[];
  openSessionId?: string;
  hold?: boolean;
  reply?: string;
  statusActivityIds?: string[];
  clarification?: string;
  restoreActivityId?: string;
  restored?: boolean;
  actionFailures?: AgentBotActionFailure[];
  issue?: 'scope' | 'review' | 'unavailable' | 'routerModel' | 'delivery' | 'evidence' | 'unsupportedModel' | 'budget';
}

export interface AgentBotNoticeSources {
  rootId: string;
  inputIds: string[];
  coveredGoals?: ParallelBuddyMeta['coveredGoals'];
  ownerNotice?: boolean;
}

export type Route =
  | ({ targets: RouteTarget[]; moveInputIds: string[] } & RouteNotice)
  | { kind: ActivityKind; goal: string }
  | { kind: 'append'; activityId: string; intent?: AgentBotTargetIntent; moveInputIds: string[] };

export class InvalidSharedRequest extends Error {}

interface RoutedInput {
  decisionGroup?: symbol;
  input: Input;
  ports: AgentBotDuplexPorts;
  movedInputIds?: string[];
  target?: AgentBotInputTarget;
  grant?: AgentBotControlGrant;
}

interface Activity extends ActivitySummary {
  inputs: RoutedInput[];
  runAbort?: AbortController;
  runCompletion?: Promise<void>;
  running: boolean;
  closing?: boolean;
  sealed: boolean;
  version: number;
  toolStarted: boolean;
  lastOutcome?: 'completed' | 'failed' | 'interrupted';
  project?: { activityId: string; sessionId: string; inputIds: string[] };
}

export interface AgentBotDuplexRun {
  rootId: string;
  kind: ActivityKind;
  goal: string;
  inputs: (Input & { part?: string })[];
  movedInputIds: string[];
  closeoutIntent?: Exclude<AgentBotTargetIntent, 'cancel'>;
  cancelIntent?: true;
  grant?: AgentBotControlGrant;
  promoteControl(): void;
  conclusion?: string;
  project?: { activityId: string; sessionId: string; inputIds: string[] };
  recordProject(project: NonNullable<AgentBotDuplexRun['project']>): void;
  markToolStarted(): void;
}

export interface AgentBotRunReplyObject {
  statusText?: string;
  publicationHandled?: true;
  dispatched?: true;
  outcome?: 'completed' | 'failed';
  archived?: boolean;
  conclusion?: string;
  failureReason?: string;
}

type AnswerStage = 'beginMs' | 'readyMs' | 'restoreMs' | 'candidatesMs' | 'priorMs' | 'projectsMs'
  | 'activitiesMs' | 'selectionMs' | 'routeMs' | 'providersMs' | 'historyMs' | 'catalogMs' | 'chatsMs'
  | 'participantsMs' | 'answerMs' | 'publishMs';
export type MarkAnswerStage = (stage: AnswerStage) => void;

export interface AgentBotDuplexPorts {
  sessionId: string;
  restorePending?(): Promise<{ input: Input; rootId?: string; targets?: AgentBotInputTarget[] }[]>;
  restoreActivities?(): Promise<{
    id: string;
    goal: string;
    conclusion?: string;
    status?: ActivityLifecycleStatus;
    projects?: ActivityProjectSummary[];
    createdAt?: number;
    collaborationId?: string;
  }[]>;
  restoreProjects?(): Promise<{ rootId: string; goal: string; activityId: string; sessionId: string; inputIds: string[]; conclusion?: string }[]>;
  receive(input: Input): Promise<'accepted' | 'duplicate'>;
  waitUntilReady(signal: AbortSignal): Promise<void>;
  resolveTarget?(rootId: string): Promise<{ goal: string; project?: AgentBotDuplexRun['project']; conclusion?: string }>;
  resolveQuotedActivity?(input: Input): Promise<{
    id: string;
    goal: string;
    archived?: boolean;
    conclusion?: string;
    status?: ActivityLifecycleStatus;
    projects?: ActivityProjectSummary[];
  } | undefined>;
  decide(
    input: Input,
    activities: readonly ActivitySummary[],
    signal: AbortSignal,
    quotedActivityId?: string,
    quotedContext?: {
      archivedActivityId?: string;
      archivedActivityTitle?: string;
      closingActivityId?: string;
      closingActivities?: readonly ActivitySummary[];
      quotedActivityState?: 'open' | 'closing' | 'archived';
      quotedActivityId?: string;
      appendableActivityIds?: ReadonlySet<string>;
      pinnedActivityId?: string;
    },
  ): Promise<Route>;
  observeRouting?(metrics: {
    queueMs: number; elapsedMs: number; combined: boolean; fallback: boolean; failed: boolean; batchSize: number; source: string;
  }): void;
  observeAnswer?(metrics: Partial<Record<AnswerStage, number>> & { queueMs: number; totalMs: number }): void;
  answer?(request: AgentBotDecisionRequest, pending: readonly { text: string; reply: string }[], mark: MarkAnswerStage): Promise<{ reply: string; needsDecision: boolean }>;
  decideBatch?(requests: AgentBotDecisionRequest[], replies?: string[]): Promise<Route[]>;
  beginDecision?(input: Input): Promise<void>;
  authorize?(input: Input, actions: AgentBotAction[], signal: AbortSignal, mixed: boolean): Promise<AgentBotControlGrant[]>;
  restore?(input: Input, grant: AgentBotControlGrant): Promise<boolean>;
  current?(input: Input, grant: AgentBotControlGrant): Promise<boolean>;
  restoreCloseout?(input: Input, rootId: string): Promise<AgentBotControlGrant | undefined>;
  notice?(input: Input, notice: RouteNotice, sources?: AgentBotNoticeSources): Promise<void>;
  archivedNotice?(input: Input, rootId: string): Promise<void>;
  duplicateLifecycleNotice?(input: Input, rootId: string): Promise<void>;
  skip?(input: Input, outcome?: 'displayed' | 'clarifying'): Promise<void>;
  reserveReceipt?(input: Input, targets: readonly AgentBotInputTarget[]): Promise<boolean | AgentBotInputTarget[]>;
  followUp?(input: Input, decisions: GoalFollowUp[], current: () => boolean): Promise<void>;
  syncGoalTitle?(rootId: string, goalUpdate: NonNullable<AgentBotInputTarget['goalUpdate']>): Promise<void> | void;
  bind(input: Input, rootId: string, targets?: AgentBotInputTarget[], batchCandidates?: ReadonlyMap<string, 'available' | 'closing'>): Promise<void | AgentBotInputTarget[]>;
  run(batch: AgentBotDuplexRun, signal: AbortSignal): Promise<string | AgentBotRunReplyObject>;
  publish(rootId: string, inputs: Input[], text: string, statusOnly?: true): Promise<{
    published: boolean; delegated: boolean; delivered: boolean; uncovered?: readonly string[];
  }>;
  failRouting?(input: Input, issue: AgentBotRoutingIssue): Promise<boolean>;
  rejectRouting?(input: Input): Promise<void>;
  carryoverInputs?(input: Input): Promise<Input[]>;
  settle(input: Input, rootId: string, result: 'completed' | 'failed' | 'interrupted', delegated?: boolean,
    retryFrom?: 'failed' | 'interrupted', failureReason?: string): Promise<void>;
  afterPublishSettle?(
    rootId: string,
    inputs: Input[],
    result: 'completed' | 'failed' | 'interrupted',
    delegated: boolean,
    idle: () => boolean,
  ): Promise<{ archived?: boolean } | void>;
  warn(error?: unknown): void;
}

export type AgentBotDecisionRequest = Parameters<AgentBotDuplexPorts['decide']>;
interface QueuedDecision {
  reply?: string;
  input: Input;
  ports: AgentBotDuplexPorts;
  rootId?: string;
  targets?: AgentBotInputTarget[];
  observeOnly: boolean;
  ownerDecision: boolean;
  queuedAt: number;
  retryAlone?: boolean;
  retriedBackground?: boolean;
}

export function agentBotNewActivityId(inputId: string, index: number) {
  return index === 0 ? inputId : 'activity-' + createHash('sha256').update(JSON.stringify([inputId, index])).digest('hex').slice(0, 40);
}

function isDialogue(job: QueuedDecision) {
  return Boolean(job.ownerDecision && job.ports.answer && job.ports.decideBatch && !job.rootId && !job.targets);
}

function canBatch(job: QueuedDecision) {
  return !job.retryAlone && !job.input.replyToClientId && !job.input.referencedGoalId && job.ports.decideBatch && !job.rootId && !job.targets
    && (!job.input.activityRootId || job.observeOnly);
}

const decisionCharBudget = 48_000;

function takeDecisions(queue: QueuedDecision[]) {
  const first = queue[0]!;
  const staged = queue.findIndex(isDialogue);
  if (staged >= 0 && !queue.slice(0, staged).some(job => job.rootId || job.targets)) {
    return queue.splice(staged, 1);
  }
  const boundary = queue.findIndex(job => !canBatch(job) || isDialogue(job));
  const user = queue.findIndex(job => job.ownerDecision);
  if (user >= 0 && (first.retryAlone || boundary === user || (first.retriedBackground && !canBatch(first)))
    && !queue.slice(0, user).some(job => job.rootId || job.targets)) {
    return queue.splice(user, 1);
  }
  if (!canBatch(first)) return queue.splice(0, 1);
  const waiting = boundary < 0 ? queue : queue.slice(0, boundary);
  const picked = new Set<QueuedDecision>();
  let chars = 0;
  const add = (job: QueuedDecision) => {
    const length = job.input.text.length;
    if (picked.size && (picked.size >= 8 || chars + length > decisionCharBudget)) return false;
    chars += length;
    picked.add(job);
    return true;
  };
  const oldest = waiting.find(job => !job.ownerDecision && performance.now() - job.queuedAt >= BACKGROUND_FAIRNESS_MS);
  const priority = waiting.find(job => job.ownerDecision);
  if (priority && oldest) {
    add(priority);
    add(oldest);
  }
  for (const job of waiting) if (job.ownerDecision && !picked.has(job) && !add(job)) break;
  for (const job of waiting) if (!job.ownerDecision && !picked.has(job) && !add(job)) break;
  const batch = waiting.filter(job => picked.has(job));
  for (const job of batch) queue.splice(queue.indexOf(job), 1);
  return batch;
}

interface Chat {
  activeOwner?: QueuedDecision;
  planning?: AbortController;
  steer?: () => void;
  decisions: QueuedDecision[];
  yieldBackground?: () => void;
  applying?: symbol;
  admission: Promise<void>;
  routing: Promise<void>;
  controller: AbortController;
  activities: Map<string, Activity>;
  running: number;
  routingCount: number;
  restoring?: Promise<void>;
  restored?: boolean;
  restoredPending?: boolean;
}

const MAX_ACTIVE = 4;
const BACKGROUND_FAIRNESS_MS = 10_000;
const BACKGROUND_DECISION_TIMEOUT_MS = 45_000;
const REBATCH_GRACE_MS = 1_500;

function routingFailureIssue(error: unknown): AgentBotRoutingIssue {
  const code = (error as { code?: unknown } | null)?.code;
  if (error instanceof AgentBotModelSwitchUnavailable) return 'modelSwitch';
  if (error instanceof AgentBotRouterModelUnavailable || error instanceof AgentBotRoutingUnavailable
    || code === 'AGENT_BOT_AUXILIARY_UNAVAILABLE') return 'routerModel';
  if (code === 'PERMISSION_DENIED') return 'scope';
  if (!(error instanceof AgentBotDecisionProblem)) return 'unavailable';
  if (error.reason === 'scope') return 'scope';
  if (error.reason === 'target' || error.reason === 'reference' || error.reason === 'evidence') return 'target';
  return 'format';
}

class DeferredObservation extends Error {}
export class RebatchOwnerInputs extends Error {}

function steerPendingOwner(chat: Chat) {
  const next = chat.decisions[0];
  if (!chat.applying && chat.activeOwner && next?.ownerDecision && canBatch(next)
    && chat.activeOwner.input.text.length + next.input.text.length <= decisionCharBudget) chat.steer?.();
}

async function observeBackground<T>(chat: Chat, decide: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const signal = AbortSignal.any([chat.controller.signal, controller.signal, AbortSignal.timeout(BACKGROUND_DECISION_TIMEOUT_MS)]);
  chat.yieldBackground = () => controller.abort();
  if (chat.decisions.some(job => job.ownerDecision)) chat.yieldBackground();
  try {
    signal.throwIfAborted();
    return await decide(signal);
  } catch (error) {
    if (signal.aborted && !chat.controller.signal.aborted) throw new DeferredObservation();
    throw error;
  } finally {
    chat.yieldBackground = undefined;
  }
}

function isClosing(activity: Activity): boolean {
  return Boolean(activity.closing) || activity.inputs.some(entry => Boolean(entry.target?.intent));
}

function summarizeActivity(activity: Activity): ActivitySummary {
  const note = summarizeActivityNote(activity.conclusion);
  return {
    id: activity.id,
    kind: activity.kind,
    goal: activity.goal,
    status: deriveActivityLifecycleStatus({
      running: activity.running,
      hasPendingInputs: activity.inputs.length > 0,
      hasConclusion: Boolean(note),
      lastOutcome: activity.lastOutcome,
      projects: activity.projects,
    }),
    ...(activity.inputs.some(entry => entry.target?.directSession && entry.target.new) && { dispatchPending: true }),
    pendingInputs: activity.sealed || activity.toolStarted ? [] : activity.inputs.filter(entry => !entry.target?.instruction && !entry.target?.part && !entry.target?.assignment).map(({ input }) => ({
      id: input.clientId, text: input.text || input.attachmentNames?.join(', ') || '',
    })),
    conclusion: note,
    createdAt: activity.createdAt,
    collaborationId: activity.collaborationId,
    ...(activity.projects?.length ? { projects: activity.projects } : {}),
    ...(isClosing(activity) ? { closeoutInProgress: true } : {}),
  };
}


async function drainRouting(chat: Chat): Promise<void> {
  let routing: Promise<void>;
  do {
    routing = chat.routing;
    await routing;
    chat.controller.signal.throwIfAborted();
  } while (routing !== chat.routing);
}

export function createAgentBotDuplex(ownerBurstMs = 0) {
  const chats = new Map<string, Chat>();

  function chatFor(sessionId: string): Chat {
    const existing = chats.get(sessionId);
    if (existing) return existing;
    const chat: Chat = { decisions: [], admission: Promise.resolve(), routing: Promise.resolve(), activities: new Map<string, Activity>(),
      controller: new AbortController(), running: 0, routingCount: 0 };
    chats.set(sessionId, chat);
    return chat;
  }

  function admit<T>(chat: Chat, operation: () => Promise<T>): Promise<T> {
    const next = chat.admission.then(() => {
      chat.controller.signal.throwIfAborted();
      return operation();
    });
    chat.admission = next.then(() => {}, () => {});
    return next;
  }

  function enqueueRoute(chat: Chat, input: Input, ports: AgentBotDuplexPorts,
    rootId?: string, targets?: AgentBotInputTarget[], observeOnly = false) {
    const ownerDecision = !input.receipt && !input.systemEvent && !observeOnly;
    if (ownerDecision) {
      chat.routingCount++;
      chat.yieldBackground?.();
      if (!rootId && !targets && ports.answer) chat.planning?.abort();
    }
    chat.decisions.push({ input, ports, rootId, targets, observeOnly, ownerDecision, queuedAt: performance.now() });
    if (chat.decisions.length === 1) steerPendingOwner(chat);
    scheduleDecision(chat, ports);
  }

  function scheduleDecision(chat: Chat, ports: AgentBotDuplexPorts) {
    chat.routing = chat.routing.then(async () => {
      if (!chat.decisions.length || chat.controller.signal.aborted) return;
      const first = chat.decisions[0]!;
      if (ownerBurstMs && !isDialogue(first) && chat.decisions.length === 1 && first.ownerDecision && canBatch(first)) {
        const remaining = ownerBurstMs - (performance.now() - first.queuedAt);
        if (remaining > 0) await new Promise<void>(resolve => setTimeout(resolve, remaining));
        if (!chat.decisions.length || chat.controller.signal.aborted) return;
      }
      const batch = takeDecisions(chat.decisions);
      if (isDialogue(batch[0]!)) {
        await processDialogue(chat, batch[0]!);
        return;
      }
      if (batch.length === 1 && batch[0]?.ownerDecision && canBatch(batch[0])) chat.activeOwner = batch[0];
      try {
        await processDecisions(chat, batch);
      } catch (error) {
        if (error instanceof RebatchOwnerInputs && batch.length === 1 && !chat.controller.signal.aborted) {
          chat.decisions.unshift(...batch);
          chat.routingCount++;
          scheduleDecision(chat, ports);
          return;
        }
        if (!(error instanceof DeferredObservation) || batch.some(job => job.ownerDecision)) throw error;
        for (const job of batch) job.retriedBackground = true;
        chat.decisions.unshift(...batch);
        scheduleDecision(chat, ports);
      } finally {
        chat.activeOwner = undefined;
        for (const job of batch) if (job.ownerDecision) chat.routingCount--;
      }
    }).catch(ports.warn);
  }

  async function processDecisions(chat: Chat, batch: QueuedDecision[]) {
    const first = batch[0]!;
    let began = performance.now();
    const signal = chat.controller.signal;
    let decisions: Route[] | undefined;
    if (batch.length > 1 && first.ports.decideBatch) {
      const decide = async (stop: AbortSignal) => {
        await first.ports.waitUntilReady(stop);
        await restoreActivities(chat, first.ports, stop);
        const requests: AgentBotDecisionRequest[] = [];
        for (const job of batch) {
          const { ports, input } = job;
          if (job.ownerDecision) await ports.beginDecision?.(input);
          const { allOpenSummaries, quotedContext } = selectCandidates(chat.activities, input);
          requests.push([input, allOpenSummaries, stop, undefined,
            job.observeOnly ? { pinnedActivityId: input.activityRootId } : quotedContext]);
        }
        return first.ports.decideBatch!(requests);
      };
      try {
        const results = batch.some(job => job.ownerDecision) ? await decide(signal) : await observeBackground(chat, decide);
        if (results.length !== batch.length) throw new Error('Incomplete Agent Bot batch.');
        const userTargets = new Set<string>();
        const latest = new Map<string, GoalFollowUp>();
        for (const [index, result] of results.entries()) {
          if (!('targets' in result)) continue;
          if (batch[index]?.ownerDecision) {
            for (const target of result.targets) if ('activityId' in target) userTargets.add(target.activityId);
          }
          for (const change of result.followUps ?? []) {
            if (latest.get(change.rootId)?.action !== 'paused') latest.set(change.rootId, change);
          }
        }
        decisions = results.map(result => 'targets' in result && result.followUps ? {
          ...result, followUps: result.followUps.filter(change => latest.get(change.rootId) === change
            && (change.action === 'paused' || !userTargets.has(change.rootId))),
        } : result);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof DeferredObservation && !batch.some(job => job.retriedBackground)) throw error;
        first.ports.warn(error);
        for (const job of batch) job.retryAlone = true;
        began = performance.now();
        const owners = batch.filter(job => job.ownerDecision);
        if (owners.length > 1) {
          chat.decisions.unshift(...batch.filter(job => !job.ownerDecision));
          batch.splice(0, batch.length, ...owners);
        } else {
          chat.decisions.unshift(...batch);
          batch.splice(0, batch.length, ...takeDecisions(chat.decisions));
        }
      }
    }
    const decisionGroup = batch.length > 1 ? Symbol() : undefined;
    chat.applying = decisionGroup;
    try {
      for (const [index, job] of batch.entries()) {
        if (signal.aborted) return;
        const { input, ports, observeOnly, rootId, targets } = job;
        let failed = false;
        if (observeOnly) {
          if (!decisions) {
            await observeBackground(chat, stop => ports.decide(input, [...chat.activities.values()].map(summarizeActivity), stop, undefined,
              { pinnedActivityId: input.activityRootId })).catch(error => {
                if (error instanceof DeferredObservation && !job.retriedBackground) throw error;
                failed = true;
                ports.warn(error);
              });
          }
        } else {
          failed = !await route(chat, input, ports, rootId, targets, false, decisions?.[index], decisionGroup, job.retriedBackground, job.retryAlone);
        }
        ports.observeRouting?.({ queueMs: Math.round(began - job.queuedAt), failed, fallback: Boolean(job.retryAlone),
          elapsedMs: Math.round(performance.now() - job.queuedAt), combined: Boolean(decisions), batchSize: batch.length,
          source: job.ownerDecision ? 'user' : input.receipt ? 'activity_receipt' : 'system' });
      }
    } finally {
      chat.applying = undefined;
      pump(chat);
    }
  }

  const pump = (chat: Chat) => {
    for (const activity of chat.activities.values()) {
      if (chat.controller.signal.aborted || chat.running >= MAX_ACTIVE) return;
      if (activity.running || !activity.inputs.length || (chat.applying && activity.inputs[0]?.decisionGroup === chat.applying)) continue;
      activity.running = true;
      chat.running++;
      activity.runCompletion = execute(chat, activity).finally(() => {
        activity.running = false;
        activity.closing = false;
        activity.sealed = false;
        chat.running--;
        if (chat.activities.get(activity.id) === activity) {
          chat.activities.delete(activity.id);
          chat.activities.set(activity.id, activity);
        }
        pump(chat);
      }).catch(activity.inputs[0]?.ports.warn ?? (() => {}));
    }
  };

  async function execute(chat: Chat, activity: Activity) {
    while (activity.inputs.length && !chat.controller.signal.aborted) {
      const group = activity.inputs[0]?.decisionGroup;
      if (group && group === chat.applying) return;
      const headIntent = activity.inputs[0]?.target?.intent;
      const split = headIntent || activity.inputs[0]?.target?.directSession || activity.inputs[0]?.input.receipt
        ? 1
        : activity.inputs.findIndex(entry => Boolean(entry.input.receipt || entry.target?.directSession || entry.target?.intent || entry.target?.afterDelivery
          || entry.decisionGroup !== group || entry.target?.assignment || (!group && (entry.target?.instruction || entry.target?.part))));
      const batch = activity.inputs.slice(0, activity.inputs[0]?.target?.afterDelivery || activity.inputs[0]?.target?.assignment ? 1 : split === -1 ? undefined : Math.max(1, split));
      const { ports } = batch[batch.length - 1]!;
      const inputs = batch.map(({ input, target }) => {
        const text = target?.instruction?.trim() || target?.part;
        return text ? { ...input, part: text } : input;
      });
      const version = activity.version;
      activity.toolStarted = false;
      if (headIntent) activity.closing = true;
      const runAbort = new AbortController();
      const executionSignal = AbortSignal.any([chat.controller.signal, runAbort.signal]);
      activity.runAbort = runAbort;
      let result: 'completed' | 'failed' | 'interrupted' = 'failed';
      let delegated = false;
      let uncovered: readonly string[] = [];
      let failureReason: string | undefined;
      let handledArchive = false;
      try {
        if (batch[0]?.input.receipt && chat.routingCount) await chat.routing;
        await ports.waitUntilReady(executionSignal);
        if (activity.version !== version) continue;
        const reply = await ports.run({
          rootId: activity.id, kind: activity.kind, goal: activity.goal, inputs,
          movedInputIds: batch.flatMap(entry => entry.movedInputIds ?? []),
          grant: batch[0]?.grant,
          promoteControl: () => {
            executionSignal.throwIfAborted();
            if (activity.version !== version || activity.sealed || activity.inputs.length !== 1 || headIntent
              || inputs[0]?.receipt || inputs[0]?.systemEvent || inputs[0]?.activityRootId !== activity.id) {
              throw new Error('The activity changed before the requested operation.');
            }
            activity.closing = true;
            activity.toolStarted = true;
          },
          ...(headIntent === 'cancel' ? { cancelIntent: true as const } : headIntent ? { closeoutIntent: headIntent } : {}),
          conclusion: activity.conclusion, project: activity.project,
          recordProject: project => { activity.project = project; },
          markToolStarted: () => {
            executionSignal.throwIfAborted();
            if (activity.version !== version || activity.sealed) throw new Error('The Agent Bot draft changed.');
            activity.toolStarted = true;
            if (headIntent) activity.sealed = true;
          },
        }, executionSignal);
        executionSignal.throwIfAborted();
        if (activity.version !== version) continue;
        activity.sealed = true;
        const text = typeof reply === 'string' ? reply : reply.statusText ?? '';
        if (typeof reply === 'object' && reply.publicationHandled) {
          handledArchive = reply.archived === true;
          result = reply.outcome === 'failed' ? 'failed' : 'completed';
          if (result === 'failed') failureReason = reply.failureReason;
          if (reply.conclusion) activity.conclusion = reply.conclusion;
          delegated = reply.dispatched === true;
        } else {
          const published = typeof reply === 'string'
            ? await ports.publish(activity.id, inputs, text)
            : await ports.publish(activity.id, inputs, text, true);
          delegated = published.delegated;
          uncovered = published.uncovered ?? [];
          if (published.delivered) {
            activity.conclusion = text;
          }
          result = uncovered.length ? 'failed' : 'completed';
        }
      } catch (error) {
        if (activity.version !== version && !activity.sealed && !chat.controller.signal.aborted) continue;
        if (!executionSignal.aborted) {
          const source = inputs.at(-1);
          ports.warn(error);
          if (source?.activityRootId && !source.receipt && !source.systemEvent) {
            await ports.notice?.(source, { issue: 'delivery' }).catch(ports.warn);
          }
        }
        result = executionSignal.aborted ? 'interrupted' : 'failed';
        failureReason = result === 'failed' ? agentBotFailureReason(error) : undefined;
      } finally {
        if (activity.runAbort === runAbort) activity.runAbort = undefined;
      }
      activity.lastOutcome = result;
      const settled = new Set(inputs.map(input => input.clientId));
      activity.inputs = activity.inputs.filter(({ input }) => !settled.has(input.clientId));
      for (const { input, ports: source } of batch) {
        const state = uncovered.length && !uncovered.includes(input.clientId) ? 'completed' : result;
        if (failureReason && state === 'failed') {
          await source.settle(input, activity.id, state, delegated, undefined, failureReason).catch(source.warn);
        } else {
          await source.settle(input, activity.id, state, delegated).catch(source.warn);
        }
      }
      if (ports.afterPublishSettle) {
        if (activity.closing && result === 'completed' && !delegated && chat.routingCount) {
          await drainRouting(chat).catch(() => undefined);
        }
        const idle = () => !activity.inputs.length && !chat.routingCount && !chat.controller.signal.aborted;
        const after = handledArchive ? { archived: true } : await ports.afterPublishSettle(activity.id, inputs, result, delegated, idle).catch(error => {
          ports.warn(error);
          return undefined;
        });
        if (after?.archived) {
          const trailing = activity.inputs.splice(0);
          for (const entry of trailing) {
            if (!entry.input.receipt && !entry.input.systemEvent) {
              await ports.archivedNotice?.(entry.input, activity.id).catch(ports.warn);
            }
            await entry.ports.settle(entry.input, activity.id, 'completed').catch(entry.ports.warn);
          }
          chat.activities.delete(activity.id);
        }
      }
      activity.closing = false;
      activity.sealed = false;
    }
  }

  async function restoreActivities(chat: Chat, ports: AgentBotDuplexPorts, signal: AbortSignal) {
    if (!chat.restored) {
      chat.restoring ??= (async () => {
        const restored = await ports.restoreActivities?.() ?? [];
        const projects = await ports.restoreProjects?.() ?? [];
        signal.throwIfAborted();
        for (const activity of restored) {
          if (!chat.activities.has(activity.id)) chat.activities.set(activity.id, {
            id: activity.id, createdAt: activity.createdAt, collaborationId: activity.collaborationId,
            goal: activity.goal,
            conclusion: activity.conclusion,
            ...(activity.status === 'failed' ? { lastOutcome: 'failed' as const } : {}),
            ...(activity.projects?.length ? { projects: activity.projects } : {}),
            kind: activity.projects?.length ? 'project' : 'question',
            pendingInputs: [], inputs: [], running: false,
            sealed: false, version: 0, toolStarted: false,
          });
        }
        for (const project of projects) {
          if (!chat.activities.has(project.rootId)) chat.activities.set(project.rootId, {
            id: project.rootId, kind: 'project', goal: project.goal, conclusion: project.conclusion, project,
            inputs: [], pendingInputs: [], running: false, sealed: false, version: 0, toolStarted: false,
          });
        }
        chat.restored = true;
      })().finally(() => { chat.restoring = undefined; });
      await chat.restoring;
    }
  }

  function selectCandidates(candidates: Map<string, Activity>, input: Input,
    quoted?: Awaited<ReturnType<NonNullable<AgentBotDuplexPorts['resolveQuotedActivity']>>>) {
    const closingCandidates = new Map<string, Activity>();
    const appendableCandidates = new Map<string, Activity>();
    for (const [id, activity] of candidates) {
      if (isClosing(activity)) closingCandidates.set(id, activity);
      else if (!input.receipt || (id !== input.receipt.rootId && !input.receipt.observeOnly
        && (!activity.collaborationId || activity.collaborationId !== candidates.get(input.receipt.rootId)?.collaborationId))) {
        appendableCandidates.set(id, activity);
      }
    }
    const quotedIsClosing = Boolean(quoted && !quoted.archived && closingCandidates.has(quoted.id));
    const activeQuoted = quoted && !quoted.archived && !quotedIsClosing ? quoted : undefined;
    const archivedQuotedId = quoted?.archived ? quoted.id : undefined;
    const closingQuotedId = quotedIsClosing ? quoted?.id : undefined;
    const closingSummaries = [...closingCandidates.values()].map(summarizeActivity);
    const allOpenSummaries = [...candidates.values()].map(summarizeActivity);
    const quotedActivityState: 'open' | 'closing' | 'archived' | undefined = quoted
      ? (quoted.archived ? 'archived' : quotedIsClosing ? 'closing' : 'open')
      : undefined;
    const appendableActivityIds = new Set(appendableCandidates.keys());
    const quotedContext = quoted || closingSummaries.length > 0 || appendableActivityIds.size < allOpenSummaries.length
      ? {
        ...(archivedQuotedId ? { archivedActivityId: archivedQuotedId } : {}),
        ...(quoted?.archived && quoted.goal ? { archivedActivityTitle: quoted.goal } : {}),
        ...(closingQuotedId ? { closingActivityId: closingQuotedId } : {}),
        ...(closingSummaries.length > 0 ? { closingActivities: closingSummaries } : {}),
        ...(quotedActivityState ? { quotedActivityState } : {}),
        ...(quoted?.id ? { quotedActivityId: quoted.id } : {}),
        appendableActivityIds,
      }
      : { appendableActivityIds };
    return { appendableCandidates, activeQuoted, allOpenSummaries, quotedContext };
  }

  async function resolveCandidates(chat: Chat, input: Input, ports: AgentBotDuplexPorts,
    alreadyBound?: string, restoredTargets?: AgentBotInputTarget[]) {
    const candidates = new Map(chat.activities);
    const selectedId = input.activityRootId ?? input.referencedGoalId;
    if (!restoredTargets && !alreadyBound && selectedId && (input.activityRootId || !candidates.has(selectedId))) {
      if (!ports.resolveTarget) throw new Error('The Agent Bot target is unavailable.');
      const resolved = await ports.resolveTarget(selectedId);
      if (!candidates.has(selectedId)) candidates.set(selectedId, {
        id: selectedId, goal: resolved.goal, project: resolved.project, conclusion: resolved.conclusion,
        kind: resolved.project ? 'project' : 'question', pendingInputs: [], inputs: [],
        running: false, sealed: false, version: 0, toolStarted: false,
      });
    }
    const explicitRoot = alreadyBound ?? input.activityRootId;
    const quoted = !restoredTargets && !explicitRoot && input.replyToClientId
      ? await ports.resolveQuotedActivity?.(input)
      : undefined;
    if (quoted?.archived) {
      candidates.delete(quoted.id);
    } else if (quoted) {
      const existingQuoted = chat.activities.get(quoted.id);
      if (!existingQuoted) {
        const activity: Activity = {
          id: quoted.id,
          goal: quoted.goal,
          conclusion: quoted.conclusion,
          ...(quoted.status === 'failed' ? { lastOutcome: 'failed' as const } : {}),
          ...(quoted.projects?.length ? { projects: quoted.projects } : {}),
          kind: quoted.projects?.length ? 'project' : 'question',
          pendingInputs: [], inputs: [], running: false, sealed: false, version: 0, toolStarted: false,
        };
        candidates.set(quoted.id, activity);
        chat.activities.set(quoted.id, activity);
      } else {
        if (!existingQuoted.conclusion && quoted.conclusion) existingQuoted.conclusion = quoted.conclusion;
        if (!existingQuoted.projects?.length && quoted.projects?.length) existingQuoted.projects = quoted.projects;
      }
    }
    return { candidates, explicitRoot, quoted };
  }

  async function dialogueRequest(chat: Chat, job: QueuedDecision, signal: AbortSignal, mark?: MarkAnswerStage): Promise<AgentBotDecisionRequest> {
    await job.ports.waitUntilReady(signal);
    mark?.('readyMs');
    await restoreActivities(chat, job.ports, signal);
    mark?.('restoreMs');
    const { candidates, quoted } = await resolveCandidates(chat, job.input, job.ports);
    const { allOpenSummaries, activeQuoted, quotedContext } = selectCandidates(candidates, job.input, quoted);
    return [job.input, allOpenSummaries, signal, activeQuoted?.id, quotedContext];
  }

  async function processDialogue(chat: Chat, first: QueuedDecision) {
    const pending: QueuedDecision[] = [first];
    const signal = chat.controller.signal;
    const planning = new AbortController();
    const stop = AbortSignal.any([signal, planning.signal]);
    const began = performance.now();
    let applying = false;
    const finish = (job: QueuedDecision, failed: boolean) => {
      chat.routingCount--;
      job.ports.observeRouting?.({ queueMs: Math.max(0, Math.round(began - job.queuedAt)), failed, fallback: false,
        elapsedMs: Math.round(performance.now() - job.queuedAt), combined: pending.length > 1, batchSize: pending.length, source: 'user' });
    };
    try {
      while (true) {
        const job = pending.at(-1)!;
        if (!job.reply) {
          const { input, ports } = job;
          let last = performance.now();
          const queueMs = Math.round(last - job.queuedAt);
          const stages: Partial<Record<AnswerStage, number>> = {};
          const mark: MarkAnswerStage = stage => {
            const now = performance.now();
            stages[stage] = Math.round(now - last);
            last = now;
          };
          await ports.beginDecision?.(input);
          mark('beginMs');
          const request = await dialogueRequest(chat, job, signal, mark);
          mark('candidatesMs');
          const previous = pending.slice(0, -1).map(item => ({ text: item.input.text, reply: item.reply! }));
          const answer = await ports.answer!(request, previous, mark);
          mark('answerMs');
          signal.throwIfAborted();
          await ports.notice?.(input, { reply: answer.reply, ...(answer.needsDecision && { needsDecision: true }) });
          mark('publishMs');
          ports.observeAnswer?.({ queueMs, ...stages, totalMs: Math.round(last - job.queuedAt) });
          if (answer.needsDecision) job.reply = answer.reply;
          else {
            await ports.skip?.(input, 'displayed');
            finish(job, false);
            pending.pop();
          }
        }
        if (!pending.length) return;
        const index = chat.decisions.findIndex(isDialogue);
        if (index === -1) break;
        const next = chat.decisions.splice(index, 1)[0]!;
        pending.push(next);
        if (pending.length > 8 || pending.reduce((n, item) => n + item.input.text.length, 0) > decisionCharBudget) {
          throw new AgentBotDecisionProblem('coverage', 'Too many pending requests to safely dispatch together.');
        }
      }
      chat.planning = planning;
      const requests = await Promise.all(pending.map(job => dialogueRequest(chat, job, stop)));
      stop.throwIfAborted();
      const decisions = await first.ports.decideBatch!(requests, pending.map(job => job.reply!));
      stop.throwIfAborted();
      if (decisions.length !== pending.length) throw new AgentBotDecisionProblem('coverage', 'Incomplete dispatch decision.');
      const group = Symbol();
      chat.applying = group;
      applying = true;
      for (const decision of decisions) {
        stop.throwIfAborted();
        const job = pending[0]!;
        const ok = await route(chat, job.input, job.ports, undefined, undefined, false, decision, group, false, false, stop);
        finish(job, !ok);
        pending.shift();
      }
    } catch (error) {
      if (!signal.aborted && planning.signal.aborted && pending.length) {
        chat.decisions.unshift(...pending);
        scheduleDecision(chat, first.ports);
        return;
      }
      for (const job of pending) {
        finish(job, true);
        if (signal.aborted) continue;
        job.ports.warn(error);
        if (!await job.ports.failRouting?.(job.input, routingFailureIssue(error)).catch(job.ports.warn)) {
          await job.ports.notice?.(job.input, { issue: 'review' }).catch(job.ports.warn);
        }
      }
    } finally {
      chat.planning = undefined;
      if (applying) {
        chat.applying = undefined;
        pump(chat);
      }
    }
  }

  async function route(chat: Chat, input: Input, ports: AgentBotDuplexPorts, alreadyBound?: string, restoredTargets?: AgentBotInputTarget[], direct = false, prepared?: Route, decisionGroup?: symbol, retriedBackground = false, retryAlone = false, draft?: AbortSignal) {
    let boundRoots = [input.clientId];
    let decisionProduced = false;
    let canRetryRouting = !alreadyBound && !restoredTargets && !direct
      && !input.activityRootId && !input.receipt && !input.systemEvent;
    try {
      const { signal } = chat.controller;
      await ports.waitUntilReady(signal);
      await restoreActivities(chat, ports, signal);
      if (alreadyBound && !input.activityRootId && !chat.activities.has(alreadyBound)) chat.activities.set(alreadyBound, {
        id: alreadyBound, kind: 'question', goal: (input.text || input.attachmentNames?.join(', ') || '').slice(0, 240), pendingInputs: [],
        inputs: [], running: false, sealed: false, version: 0, toolStarted: false,
      });
      const { candidates, explicitRoot, quoted } = await resolveCandidates(chat, input, ports, alreadyBound, restoredTargets);
      let targets = restoredTargets;
      const grants = new Map<string, AgentBotControlGrant>();
      let moves: string[] = [];
      if (!targets) {
        const { appendableCandidates, activeQuoted, allOpenSummaries, quotedContext } = selectCandidates(candidates, input, quoted);
        const pinnedRoot = alreadyBound ?? (direct ? explicitRoot : undefined);
        if (!prepared && !pinnedRoot && !input.receipt && !input.systemEvent) await ports.beginDecision?.(input);
        const decide = (stop: AbortSignal) => ports.decide(input, allOpenSummaries, stop, activeQuoted?.id, quotedContext);
        const decision: Route = pinnedRoot ? { targets: [{ activityId: pinnedRoot, useQuote: Boolean(input.replyToClientId) }], moveInputIds: [] }
          : prepared ?? (input.receipt || input.systemEvent ? await observeBackground(chat, decide) : await decide(signal));
        draft?.throwIfAborted();
        decisionProduced = true;
        let routes: RouteTarget[] = 'targets' in decision ? decision.targets
          : decision.kind === 'append' ? [{ activityId: decision.activityId, ...(decision.intent && { intent: decision.intent }) }] : [{ new: decision }];
        moves = 'moveInputIds' in decision ? decision.moveInputIds : [];
        let notice: RouteNotice | undefined;
        if (input.receipt || input.systemEvent) {
          routes = input.receipt && !input.receipt.observeOnly && !moves.length
            ? routes.filter(target => 'activityId' in target && !target.intent && !target.afterDelivery && appendableCandidates.has(target.activityId))
            : [];
          moves = [];
        } else if ('targets' in decision && (decision.statusActivityIds || decision.clarification || decision.reply || decision.openSessionId || decision.actionFailures?.length)) {
          notice = decision;
        }
        const batchCandidates = !pinnedRoot && routes.length > 1
          ? new Map([...candidates.keys()].map(id => [id, appendableCandidates.has(id) ? 'available' : 'closing'] as const))
          : undefined;
        if (input.activityRootId && (moves.length || routes.some(target => !('activityId' in target) || target.activityId !== input.activityRootId)
          || notice?.statusActivityIds?.some(id => id !== input.activityRootId))) {
          throw new Error('The selected Agent Bot activity cannot be reassigned.');
        }
        const restore = 'targets' in decision && decision.restoreActivityId;
        if (retryAlone && prepared && (restore || moves.length || routes.some(target =>
          target.afterDelivery || ('activityId' in target && target.intent)))) {
          throw new AgentBotDecisionProblem('format', 'A single-event retry cannot change an accepted batch decision.');
        }
        if (restore && !input.receipt && !input.systemEvent) {
          if (explicitRoot || routes.length || moves.length) throw new Error('Invalid Agent Bot restore request.');
          const approved = await ports.authorize?.(input, [{ id: restore, action: 'restore' }], signal, false);
          canRetryRouting = false;
          draft?.throwIfAborted();
          const restored = approved?.length === 1 && approved[0]?.action === 'restore' && approved[0].id === restore
            && await ports.restore?.(input, approved[0]);
          notice = restored
            ? { ...notice, statusActivityIds: [restore], restored: true }
            : { ...notice, issue: 'scope' };
        }
        const actions = routes.flatMap((target): AgentBotAction[] => 'activityId' in target && target.intent
          ? [{ action: target.intent, id: target.activityId, part: target.part, mode: target.mode,
            confirmationId: target.confirmationId, retain: target.retain, groupScope: target.groupScope,
            conditions: target.context?.constraints?.map(ref => input.text.slice(ref.start, ref.end)) }] : []);
        if (actions.length) {
          const mixed = routes.length > actions.length;
          const approved = input.receipt || input.systemEvent || moves.length ? []
            : await ports.authorize?.(input, actions, signal, mixed) ?? [];
          const archivedGrants = new Set(approved.filter(grant => grant.alreadyArchived).map(grant => grant.id));
          const all = routes.some(target => target.groupScope === 'all')
            || approved.some(grant => !grant.alreadyArchived && grant.scope === 'all');
          if (approved.length !== actions.length || actions.some(action => !approved.some(grant =>
            grant.id === action.id && grant.action === action.action && !grant.executionId))
            || (all && actions.some(action => !archivedGrants.has(action.id) && !appendableCandidates.has(action.id)))) {
            routes = routes.filter(target => !('activityId' in target) || !target.intent);
            notice = { ...notice, issue: 'scope' };
            moves = [];
          } else {
            if (archivedGrants.size) await ports.archivedNotice?.(input, [...archivedGrants][0]!).catch(ports.warn);
            for (const grant of approved) {
              if (!grant.alreadyArchived) grants.set(grant.id, { ...grant, scope: all ? 'all' : 'each' });
            }
            routes = routes.filter(target => !('activityId' in target) || !archivedGrants.has(target.activityId));
          }
        }
        if (notice && !routes.length) {
          draft?.throwIfAborted();
          canRetryRouting = false;
          const statusSources: AgentBotNoticeSources | undefined = notice.statusActivityIds?.length
            ? {
              rootId: notice.statusActivityIds[0]!, inputIds: [input.clientId], ownerNotice: true,
              ...(notice.statusActivityIds.length > 1 && {
                coveredGoals: notice.statusActivityIds.slice(1).map(rootId => ({ rootId, inputIds: [input.clientId] })),
              }),
            }
            : undefined;
          const deliver = (statusSources
            ? ports.notice?.(input, notice, statusSources)
            : ports.notice?.(input, notice)) ?? Promise.resolve();
          await deliver.catch(error => {
            if (!routes.length) throw error;
            ports.warn(error);
          });
          if (notice.actionFailures?.length || notice.issue) {
            await ports.rejectRouting?.(input).catch(ports.warn);
          }
        }
        const newRoutes = routes.filter(target => 'new' in target);
        const correlationId = newRoutes.length > 1 ? input.clientId : undefined;
        const rootIds = newRoutes.map((_, index) => agentBotNewActivityId(input.clientId, index));
        targets = routes.map(target => {
          const index = 'new' in target ? newRoutes.indexOf(target) : -1;
          const rootId = 'activityId' in target ? target.activityId : rootIds[index]!;
          return {
          rootId,
          ...('new' in target && {
            new: target.new, ...(rootId !== input.clientId && { rootInputId: input.clientId }), speakerLabel: target.speakerLabel,
            correlationId, collaborationMode: target.collaborationMode, collaborationRole: target.collaborationRole,
            requestedModel: target.requestedModel, allowModelFallback: target.allowModelFallback,
            observedActivityIds: target.collaborationMode === 'compete_and_review' && target.collaborationRole === 'reviewer'
              ? [...new Set([...rootIds.filter(id => id !== rootId), ...target.observedActivityIds ?? []])]
              : target.observedActivityIds,
          }),
          ...('intent' in target && target.intent && { intent: target.intent }),
          ...(target.afterDelivery && { afterDelivery: target.afterDelivery }),
          ...(target.keepOpen && { keepOpen: target.keepOpen }),
          ...(target.retainAfterReport && { retainAfterReport: true as const }),
          ...(target.assignment && { assignment: target.assignment }),
          ...(target.directSession && { directSession: target.directSession }),
          ...(target.resumeFrom && { resumeFrom: target.resumeFrom }),
          ...(target.goalUpdate && { goalUpdate: target.goalUpdate }),
          ...(target.instruction && { instruction: target.instruction }),
          ...(target.sharedRequest && { sharedRequest: true }),
          part: target.part, context: target.context, attachmentIds: target.attachmentIds,
          ...(target.attachmentSources && { attachmentSources: target.attachmentSources }),
          useQuote: target.useQuote,
          groupScope: grants.get(rootId)?.scope ?? target.groupScope,
          state: 'running',
          };
        });
        const allowed = pinnedRoot || input.activityRootId ? candidates : appendableCandidates;
        const lifecycleTarget = (target: RouteTarget) => 'activityId' in target
          && (target.intent === 'closeout' || target.intent === 'archive_only');
        if (!batchCandidates && routes.some(target => 'activityId' in target
          && !allowed.has(target.activityId)
          && !(lifecycleTarget(target) && candidates.has(target.activityId)))) {
          throw new AgentBotDecisionProblem('target', 'The selected activity is no longer available.');
        }
        await ports.waitUntilReady(signal);
        signal.throwIfAborted();
        if (routes.length) draft?.throwIfAborted();
        if ('targets' in decision && decision.followUps?.length && !input.systemEvent && !pinnedRoot) {
          const changes = decision.followUps.filter(change => !routes.some(route =>
            'activityId' in route && route.activityId === change.rootId) && (!retryAlone || change.action !== 'continue'));
          if (changes.length) await ports.followUp?.(input, changes, () => !signal.aborted
            && !chat.decisions.some(job => job.ownerDecision)).catch(ports.warn);
        }
        if (input.receipt && targets.length) {
          const reserved = await ports.reserveReceipt?.(input, targets);
          targets = Array.isArray(reserved) ? reserved : reserved ? targets : [];
        }
        canRetryRouting = false;
        if (!targets.length) {
          if (!ports.skip) throw new Error('Agent Bot cannot persist an empty decision.');
          await ports.skip(input, notice?.issue || notice?.clarification !== undefined ? 'clarifying' : notice?.statusActivityIds?.length || notice?.reply ? 'displayed' : undefined);
          return true;
        }
        if (!alreadyBound) {
          const selected = targets;
          const bind = () => batchCandidates
            ? ports.bind(input, selected[0]!.rootId, selected, batchCandidates)
            : ports.bind(input, selected[0]!.rootId, selected);
          const bound = direct ? await bind() : await admit(chat, () => {
            draft?.throwIfAborted();
            return bind();
          });
          targets = bound ?? selected.filter(target => target.new || allowed.has(target.rootId));
          if (notice) {
            const reply = notice.reply;
            if (reply || notice.issue || notice.statusActivityIds || notice.actionFailures?.length || notice.openSessionId || notice.clarification !== undefined) {
              const sources: AgentBotNoticeSources | undefined = targets[0] ? {
                rootId: targets[0].rootId,
                inputIds: [input.clientId],
                ...(targets.length > 1 && {
                  coveredGoals: targets.slice(1).map(target => ({ rootId: target.rootId, inputIds: [input.clientId] })),
                }),
              } : undefined;
              const payload = { reply, statusActivityIds: notice.statusActivityIds, clarification: notice.clarification,
                ...(notice.openSessionId && { openSessionId: notice.openSessionId }),
                ...(notice.actionFailures?.length && { actionFailures: notice.actionFailures }),
                ...(notice.issue && { issue: notice.issue }) };
              const deliver = (sources ? ports.notice?.(input, payload, sources) : ports.notice?.(input, payload)) ?? Promise.resolve();
              await deliver.catch(ports.warn);
              if (notice.actionFailures?.length || notice.issue) {
                await ports.rejectRouting?.(input).catch(ports.warn);
              }
            }
          }
        }
      }
      boundRoots = targets.map(target => target.rootId);
      signal.throwIfAborted();
      const group = targets.filter(binding => binding.intent && binding.groupScope === 'all');
      if (group.length) {
        const snapshots = group.map(binding => {
          const target = chat.activities.get(binding.rootId);
          return { binding, target, version: target?.version, lastInput: target?.inputs.at(-1) };
        });
        const authorized = group.length === grants.size && (await Promise.all(group.map(binding => {
          const grant = grants.get(binding.rootId);
          return grant?.scope === 'all' && grant.action === binding.intent && ports.current?.(input, grant);
        }))).every(Boolean);
        signal.throwIfAborted();
        const current = authorized && snapshots.every(({ binding, target, version, lastInput }) =>
          target && target === chat.activities.get(binding.rootId) && !target.closing && target.version === version
          && target.inputs.at(-1) === lastInput && !target.inputs.some(entry => entry.input.clientId === input.clientId)
          && (!input.activityRootId || input.activityRootId === target.id));
        if (!current) {
          if (!input.receipt) await ports.notice?.(input, { issue: 'scope' }).catch(ports.warn);
          for (const binding of group) await ports.settle(input, binding.rootId, 'failed');
        }
        const rest = targets.filter(binding => !group.includes(binding));
        targets = current ? [...group, ...rest] : rest;
      }
      const withdrawals: Promise<void>[] = [];
      for (const binding of targets) {
        const target: Activity = chat.activities.get(binding.rootId) ?? candidates.get(binding.rootId) ?? {
          id: binding.rootId, kind: binding.new?.kind ?? 'question',
          goal: summarizeActivityNote(binding.new?.goal) ?? (binding.part?.trim() || input.text || input.attachmentNames?.join(', ') || '').slice(0, 240),
          inputs: [], pendingInputs: [], running: false, sealed: false, version: 0, toolStarted: false,
          collaborationId: binding.correlationId, createdAt: Date.now(),
        };
        if (target.inputs.some(entry => entry.input.clientId === input.clientId)) continue;
        const version = target.version;
        const lastInput = target.inputs.at(-1);
        const grant = grants.get(binding.rootId) ?? (restoredTargets && (binding.intent === 'closeout' || binding.intent === 'closeout_only')
          ? await ports.restoreCloseout?.(input, binding.rootId) : undefined);
        if ((input.activityRootId && input.activityRootId !== binding.rootId)
          || (binding.intent && (!grant || grant.action !== binding.intent
            || (binding.groupScope !== 'all' && !await ports.current?.(input, grant))
            || version !== target.version || lastInput !== target.inputs.at(-1)))
          || (input.receipt && (binding.new || binding.intent || binding.afterDelivery || binding.rootId === input.receipt.rootId))) {
          if (!input.receipt) await ports.notice?.(input, { issue: 'scope' }).catch(ports.warn);
          await ports.settle(input, binding.rootId, 'failed');
          continue;
        }
        if (isClosing(target) && !binding.intent) {
          await ports.notice?.(input, { issue: 'scope' }).catch(ports.warn);
          await ports.settle(input, binding.rootId, 'failed');
          continue;
        }
        if (binding.goalUpdate) {
          target.goal = binding.goalUpdate.title;
          await ports.syncGoalTitle?.(binding.rootId, binding.goalUpdate);
        }
        const currentHead = target.inputs[0];
        const incomingLifecycle = binding.intent === 'closeout' || binding.intent === 'archive_only';
        if (incomingLifecycle && !binding.context?.constraints?.length
          && currentHead?.grant
          && !currentHead.target?.context?.constraints?.length
          && (currentHead.target?.intent === 'closeout' || currentHead.target?.intent === binding.intent)) {
          await ports.duplicateLifecycleNotice?.(input, target.id).catch(ports.warn);
          await ports.settle(input, target.id, 'completed');
          continue;
        }
        if (binding.intent === 'cancel') {
          target.runAbort?.abort();
          const withdrawn = target.inputs.splice(0);
          target.version++;
          target.inputs.unshift({ input, ports, target: binding, grant });
          chat.activities.set(target.id, target);
          for (const entry of withdrawn) {
            withdrawals.push(entry.ports.settle(entry.input, target.id, 'interrupted').catch(entry.ports.warn));
          }
          continue;
        }
        const movedInputIds: string[] = [];
        if (moves.length) {
          for (const activity of chat.activities.values()) {
            if (activity === target || activity.sealed || activity.toolStarted || activity.project) continue;
            const movable = activity.inputs.filter(entry => !entry.input.receipt && !entry.input.activityRootId
              && !entry.input.replyToClientId && !entry.input.attachmentNames?.length && !entry.target?.instruction && !entry.target?.part && !entry.target?.assignment
              && !entry.target?.directSession && !entry.target?.intent && !entry.target?.afterDelivery && !entry.target?.correlationId && !entry.target?.attachmentIds
              && !entry.target?.context?.constraints?.length && !entry.target?.context?.messages?.length && !entry.target?.context?.userQuotes?.length
              && moves.includes(entry.input.clientId));
            for (const entry of movable) {
              activity.inputs = activity.inputs.filter(value => value !== entry);
              activity.version++;
              try {
                await entry.ports.bind(entry.input, target.id);
                target.inputs.push(entry);
                movedInputIds.push(entry.input.clientId);
                if (!target.sealed && !target.toolStarted) target.version++;
              } catch {
                activity.inputs.unshift(entry);
                ports.warn(new Error('Could not update the Agent Bot input binding.'));
              }
            }
          }
        }
        if (!target.sealed && !target.toolStarted) target.version++;
        target.inputs.push({ input, ports, movedInputIds, target: binding, grant,
          decisionGroup: input.receipt || binding.intent || input.attachmentNames?.length || moves.length ? undefined : decisionGroup });
        chat.activities.set(target.id, target);
      }
      if (withdrawals.length) await Promise.all(withdrawals);
      pump(chat);
    } catch (error) {
      if (draft?.aborted && error === draft.reason) throw error;
      if (error instanceof RebatchOwnerInputs || error instanceof DeferredObservation && !retriedBackground) throw error;
      if (!chat.controller.signal.aborted) {
        ports.warn(error);
        if (decisionProduced) await ports.rejectRouting?.(input).catch(ports.warn);
        if (canRetryRouting && await ports.failRouting?.(input, routingFailureIssue(error)).catch(failure => {
          ports.warn(failure);
          return false;
        })) {
          pump(chat);
          return false;
        }
        if (!input.receipt && !input.systemEvent && !alreadyBound && !restoredTargets) {
          const issue = error instanceof AgentBotRouterModelUnavailable ? 'routerModel'
            : error instanceof AgentBotRoutingUnavailable || error instanceof AgentBotModelSwitchUnavailable ? 'unavailable' : 'review';
          await ports.notice?.(input, {
            issue,
            ...(error instanceof AgentBotRouterModelUnavailable && error.clarification
              ? { clarification: error.clarification } : {}),
          }).catch(ports.warn);
        }
      }
      const failureReason = chat.controller.signal.aborted ? undefined : agentBotFailureReason(error);
      for (const root of boundRoots) {
        const state = chat.controller.signal.aborted ? 'interrupted' : 'failed';
        if (failureReason) {
          await ports.settle(input, root, state, undefined, undefined, failureReason).catch(ports.warn);
        } else {
          await ports.settle(input, root, state).catch(ports.warn);
        }
      }
      pump(chat);
      return false;
    }
    return true;
  }

  return {
    onDecision(sessionId: string, steer: () => void) {
      const chat = chatFor(sessionId);
      chat.steer = steer;
      steerPendingOwner(chat);
      return () => { if (chat.steer === steer) chat.steer = undefined; };
    },
    async review(sessionId: string, run: (signal: AbortSignal, activities: ActivitySummary[]) => Promise<void>, inputIds: readonly string[] = []) {
      const chat = chatFor(sessionId);
      while (!chat.controller.signal.aborted) {
        const activities = [...chat.activities.values()];
        const dispatching = activities.filter(activity => activity.inputs.some(entry =>
          entry.target?.directSession && inputIds.includes(entry.input.clientId)));
        if (dispatching.length) {
          const running = dispatching.some(activity => activity.running) ? dispatching : activities;
          const completions = running.flatMap(activity => activity.running && activity.runCompletion ? [activity.runCompletion] : []);
          if (completions.length) {
            await Promise.race(completions);
            continue;
          }
        }
        const result = chat.routing.then(async () => {
          chat.controller.signal.throwIfAborted();
          if (chat.routingCount) return false;
          const controller = new AbortController();
          chat.yieldBackground = () => controller.abort();
          try {
            await run(AbortSignal.any([controller.signal, chat.controller.signal]), [...chat.activities.values()].map(summarizeActivity));
            return !controller.signal.aborted;
          } catch (error) {
            if (!controller.signal.aborted) throw error;
            return false;
          } finally {
            chat.yieldBackground = undefined;
          }
        });
        chat.routing = result.then(() => {}, () => {});
        if (await result) return;
      }
    },
    async submit(input: Input | undefined, ports: AgentBotDuplexPorts, restoreSelection = false) {
      const scope = chatFor(ports.sessionId);
      await admit(scope, async () => {
        const received = input ? await ports.receive(input) : undefined;
        if (!scope.restoredPending || restoreSelection) {
          const pending = await ports.restorePending?.() ?? [];
          scope.restoredPending = true;
          for (const entry of pending) {
            if (entry.input.clientId === input?.clientId && received !== 'duplicate') continue;
            enqueueRoute(scope, entry.input, ports, entry.rootId, entry.targets);
          }
        }
        if (input && received !== 'duplicate') {
          const carried = (await ports.carryoverInputs?.(input).catch(error => {
            ports.warn(error);
            return [];
          })) ?? [];
          for (const entry of carried) enqueueRoute(scope, entry, ports);
          enqueueRoute(scope, input, ports);
        }
      });
    },
    changeArchive(sessionId: string, rootId: string, archive: boolean,
      write: () => Promise<AgentBotActivityArchiveResult>, automatic = false, retainActivity = false) {
      const chat = chatFor(sessionId);
      return admit(chat, async () => {
        const activity = chat.activities.get(rootId);
        if (archive && ((automatic && chat.routingCount) || activity?.running || activity?.inputs.length)) return 'busy';
        const result = await write();
        if (archive && !retainActivity && result === 'ok') chat.activities.delete(rootId);
        if (!archive && result === 'ok') chat.restored = false;
        return result;
      });
    },
    async dispatchCloseout(
      sessionId: string,
      rootId: string,
      prepare: (signal: AbortSignal) => Promise<
        | { mode: 'done'; result: AgentBotActivityArchiveResult }
        | { mode: 'agent'; goal?: string; start: (signal: AbortSignal, waitForRouting: () => Promise<void>) => Promise<{ archived: boolean }> }
      >,
      resume?: true,
    ): Promise<AgentBotActivityArchiveResult> {
      const chat = chatFor(sessionId);
      if (resume) {
        const ongoing = chat.activities.get(rootId);
        if (ongoing?.running) await ongoing.runCompletion;
        await drainRouting(chat);
      }
      return admit(chat, async () => {
        const existing = chat.activities.get(rootId);
        if (existing?.running || existing?.inputs.length) return 'busy';
        const prepared = await prepare(chat.controller.signal);
        if (prepared.mode === 'done') {
          if (prepared.result === 'ok') chat.activities.delete(rootId);
          return prepared.result;
        }
        const activity: Activity = existing ?? {
          id: rootId,
          kind: 'project',
          goal: prepared.goal ?? rootId,
          pendingInputs: [],
          inputs: [],
          running: false,
          sealed: false,
          version: 0,
          toolStarted: false,
        };
        activity.running = true;
        activity.sealed = true;
        activity.closing = true;
        chat.running++;
        chat.activities.set(rootId, activity);
        let archived = false;
        activity.runCompletion = prepared.start(chat.controller.signal, () => drainRouting(chat)).then(outcome => {
          archived = outcome.archived;
        }, () => {
          archived = false;
        }).finally(() => {
          activity.running = false;
          activity.sealed = false;
          activity.closing = false;
          chat.running--;
          if (chat.activities.get(rootId) === activity) {
            if (archived && !activity.inputs.length) {
              chat.activities.delete(rootId);
            } else {
              chat.activities.delete(rootId);
              chat.activities.set(rootId, activity);
            }
          }
          pump(chat);
        });
        return 'pending';
      });
    },
    abortAll() {
      for (const chat of chats.values()) chat.controller.abort();
      chats.clear();
    },
  };
}

export async function runAgentBotModel(
  open: (host: HostToolRun) => Promise<LocalAgentRuntime>,
  prompt: string,
  signal: AbortSignal,
  invoke?: HostToolRun['invoke'],
  observe?: {
    images?: readonly AgentBotVisionImage[];
    preview?: { update(text: string): void; clear(): void };
    onDecision?(steer: () => void): () => void;
    beforeSend(runtime: LocalAgentRuntime): Promise<void>;
    complete(runtime: LocalAgentRuntime, meta: { compacted: boolean; usage?: { input: number; cached: number }; modelMs: number; firstTextMs?: number; runtime?: string }): Promise<void>;
    waitForCompaction?: boolean;
  },
): Promise<string> {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  stop.throwIfAborted();
  let runtime: AgentBotRoutingRuntime | undefined;
  let text = '';
  let ended = false;
  let releaseDecision: (() => void) | undefined;
  let rebatch = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let compacted = false;
  let usage: { input: number; cached: number } | undefined;
  const beganAt = performance.now();
  let firstTextMs: number | undefined;
  let settle!: (value: boolean) => void;
  const terminal = new Promise<boolean>(resolve => { settle = resolve; });
  const abort = () => settle(false);
  stop.addEventListener('abort', abort, { once: true });
  try {
    runtime = await open({
      signal: stop,
      emit: event => {
        if (!event || typeof event !== 'object' || stop.aborted) return;
        const { type, data } = event as { type?: string; data?: unknown };
        if (type === 'compacted') {
          compacted = true;
          return;
        }
        if (type === 'usage' && data && typeof data === 'object' && 'input' in data && 'cached' in data
          && typeof data.input === 'number' && typeof data.cached === 'number') usage = { input: data.input, cached: data.cached };
        if (ended) return;
        if (type === 'tool_started') {
          observe?.preview?.clear();
          text = '';
        }
        if (type === 'text' && typeof data === 'string') {
          if (data) firstTextMs ??= Math.round(performance.now() - beganAt);
          text += data;
          if (!rebatch) observe?.preview?.update(text);
        }
        if (type === 'turn_end') {
          ended = true;
          settle((data as { status?: string } | null)?.status === 'completed');
        }
      },
      invoke: invoke ?? (() => Promise.reject(new Error('The Agent Bot discriminator has no tools.'))),
    });
    stop.throwIfAborted();
    let sent = false;
    releaseDecision = observe?.onDecision?.(() => {
      if (ended || rebatch || stop.aborted || !runtime) return;
      rebatch = true;
      if (!sent) return runtime.prepareNextBatch?.();
      observe?.preview?.clear();
      grace = setTimeout(abort, REBATCH_GRACE_MS);
      const text = JSON.stringify({ source: 'inbox', instruction: reviewRules.rebatch });
      void runtime.call('steer', { parts: [{ type: 'text', text }] }).catch(abort);
    });
    if (rebatch) throw new RebatchOwnerInputs();
    await observe?.beforeSend(runtime);
    stop.throwIfAborted();
    if (rebatch) throw new RebatchOwnerInputs();
    sent = true;
    const parts: Array<{ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }> = [
      { type: 'text', text: prompt },
      ...(observe?.images ?? []).map(image => ({ type: 'image' as const, mimeType: image.mimeType, data: image.data })),
    ];
    void runtime.call('send', { parts }).catch(() => settle(false));
    const success = await terminal;
    if (rebatch && !signal.aborted) throw new RebatchOwnerInputs();
    if (!success) throw new AgentBotRoutingUnavailable('Agent Bot model did not finish.');
    stop.throwIfAborted();
    if (observe) {
      const modelMs = Math.round(performance.now() - beganAt);
      const postTurnCompacted = observe.waitForCompaction === false ? false : await runtime.waitForCompaction?.(stop);
      stop.throwIfAborted();
      await observe.complete(runtime, { compacted: compacted || postTurnCompacted === true, usage, modelMs, firstTextMs,
        runtime: runtime.routingRuntime ?? (runtime.resumed ? 'resumed' : 'fresh') });
    }
    return text.trim();
  } finally {
    ended = true;
    releaseDecision?.();
    if (grace) clearTimeout(grace);
    stop.removeEventListener('abort', abort);
    await runtime?.close();
  }
}

export async function waitForAgentBotBarrier(isBlocked: () => boolean, signal: AbortSignal) {
  const timeout = Date.now() + 180_000;
  while (isBlocked()) {
    if (Date.now() >= timeout) throw new Error('Agent Bot system wait timed out.');
    await delay(250, undefined, { signal, ref: false });
  }
  signal.throwIfAborted();
}
