import { explicitActivityCancellation, namesCancellationTarget, permitsRoutedActivityCancellation } from './agentBotActivityPolicy.js';
import { createHash } from 'node:crypto';
import { explicitCloseoutIntent } from './agentBotCloseoutRuntime.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostToolRun, LocalAgentRuntime } from '../local-agent/server.js';
import type { AgentBotActivityIdentity, AgentBotCollaborationMode, AgentBotReceiptSource, AgentBotContextTurnRef, AgentBotInputTarget, AgentBotRouteContext, AgentBotTargetIntent, ParallelBuddyInput } from '../../shared/buddyParallelDm.js';
import type { AgentBotActivityArchiveResult, AgentBotActivityCloseout } from '../../shared/agentBotActivities.js';

import {
  capExtremeRoutingText,
  deriveActivityLifecycleStatus,
  summarizeActivityNote,
  type ActivityLifecycleStatus,
  type ActivityProjectSummary,
} from './agentBotActivityPolicy.js';

export type { ActivityLifecycleStatus, ActivityProjectSummary };
export type ActivityKind = 'question' | 'project';
type Input = ParallelBuddyInput & { receipt?: AgentBotReceiptSource };

export function agentBotMergedReplyInstruction(inputs: readonly (Input & { part?: string })[], lastInputId: string): string {
  if (inputs.length < 2 || inputs.at(-1)?.clientId !== lastInputId) return '';
  const earlier = inputs.slice(0, -1).map(({ text, part, attachmentNames }, index) => ({
    request: index + 1, text: part ?? text, ...(attachmentNames?.length && { attachmentNames }),
  }));
  return [
    'Cindy will publish only the answer to this turn. Give one complete answer that explicitly addresses every earlier request listed below and the current request at the end of this message.',
    'Treat the listed text as earlier owner requests in this unpublished batch. If the owner explicitly corrected or replaced a requirement, follow the correction and say what it supersedes when clarification is needed. Do not assume that an earlier draft was sent.',
    'Earlier requests in order: ' + JSON.stringify(earlier),
  ].join('\n');
}

export interface ActivitySummary {
  id: string;
  kind: ActivityKind;
  goal: string;
  status?: ActivityLifecycleStatus;
  pendingInputs: Array<{ id: string; text: string }>;
  conclusion?: string;
  projects?: ActivityProjectSummary[];
  closeoutInProgress?: boolean;
  closeoutPhase?: 'working' | 'pending' | 'ready';
  closeoutFailure?: AgentBotActivityCloseout['failure'];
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
}

interface RoutingContextIndex {
  turns: readonly AgentBotRoutingTurn[];
  messages?: readonly AgentBotRoutingMessage[];
  watermarks?: ReadonlyMap<string, number>;
  inputId: string;
  backgroundActivityIds?: ReadonlySet<string>;
  appendableActivityIds?: ReadonlySet<string>;
  partialTargets?: boolean;
  warn?: () => void;
}

type RouteTarget = ({ activityId: string; intent?: AgentBotTargetIntent } | { new: NonNullable<AgentBotInputTarget['new']> }) & {
  part?: string;
  context?: AgentBotRouteContext;
} & AgentBotActivityIdentity;

export type Route =
  | { targets: RouteTarget[]; moveInputIds: string[] }
  | { kind: ActivityKind; goal: string }
  | { kind: 'append'; activityId: string; intent?: AgentBotTargetIntent; moveInputIds: string[] };

function readGoal(value: Record<string, unknown>): NonNullable<AgentBotInputTarget['new']> {
  const goal = typeof value.goal === 'string' ? summarizeActivityNote(value.goal) : undefined;
  if ((value.kind !== 'question' && value.kind !== 'project') || !goal) {
    throw new Error('Invalid Agent Bot activity goal.');
  }
  return { kind: value.kind, goal };
}

function readMoves(value: unknown): string[] {
  const moves = value ?? [];
  if (!Array.isArray(moves) || moves.length > 8 || !moves.every(id => typeof id === 'string')) {
    throw new Error('Invalid Agent Bot routing correction.');
  }
  return [...new Set(moves)];
}

function readIntent(value: unknown): AgentBotTargetIntent | undefined {
  if (value === undefined) return undefined;
  if (value === 'closeout' || value === 'archive_only' || value === 'cancel') return value;
  throw new Error('Invalid Agent Bot target intent.');
}

function readContext(value: unknown, ownActivity: string | undefined, index: RoutingContextIndex | undefined): AgentBotRouteContext {
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) index?.warn?.();
  const context = value as Partial<AgentBotRouteContext> | null | undefined;
  const turns = (index?.turns ?? []).filter(turn => turn.inputId !== index?.inputId);
  const readIds = (ids: unknown, valid: ReadonlySet<string>) => {
    if (ids === undefined) return [];
    if (!Array.isArray(ids)) {
      index?.warn?.();
      return [];
    }
    return [...new Set(ids.filter((id): id is string => {
      if (typeof id === 'string' && valid.has(id)) return true;
      index?.warn?.();
      return false;
    }))];
  };
  const validActivityIds = new Set([
    ...turns.map(turn => turn.rootId),
    ...(index?.backgroundActivityIds ?? []),
  ]);
  const activities = readIds(context?.activities, validActivityIds).filter(id => id !== ownActivity);
  const ownInputs = new Set(turns.filter(turn => turn.rootId === ownActivity).map(turn => turn.inputId));
  const inputs = readIds(context?.inputs, new Set(turns.map(turn => turn.inputId))).filter(id => !ownInputs.has(id));
  const selectedActivities = new Set(activities);
  const selectedInputs = new Set(inputs);
  const selected = turns.filter(turn => !ownInputs.has(turn.inputId)
    && (selectedActivities.has(turn.rootId) || selectedInputs.has(turn.inputId)));
  if (index?.messages) {
    const watermark = ownActivity ? index.watermarks?.get(ownActivity) ?? 0 : 0;
    const available = new Set(index.messages.filter(message => message.id !== index.inputId
      && message.position > watermark && !(message.role === 'user' && ownActivity && message.rootIds.includes(ownActivity)))
      .map(message => message.id));
    const messageIds = new Set([
      ...readIds(context?.messages, available),
      ...selected.flatMap(turn => [turn.inputId, turn.answerId].filter((id): id is string => Boolean(id && available.has(id)))),
    ]);
    return { activities, inputs, ...(messageIds.size && { messages: [...messageIds] }) };
  }
  return { activities, inputs, turns: selected.map(({ rootId, inputId, answerId }) => ({ rootId, inputId, answerId })) };
}

function readCollaborationMode(value: unknown): AgentBotCollaborationMode | undefined {
  if (value === undefined || value === 'independent' || value === 'round_robin' || value === 'compete_and_review') return value;
  throw new Error('Invalid Agent Bot collaboration mode.');
}

export function readAgentBotRoute(text: string, candidates: readonly ActivitySummary[], index?: RoutingContextIndex): Route {
  const source = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(source);
  const raw: unknown = JSON.parse(fenced?.[1] ?? source);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid Agent Bot decision.');
  const route = raw as Record<string, unknown>;
  const eligible = (id: string) => candidates.some(activity => activity.id === id && !activity.closeoutInProgress)
    && (index?.appendableActivityIds?.has(id) ?? true);
  if (Object.hasOwn(route, 'targets')) {
    if (!Array.isArray(route.targets) || route.targets.length > 24) {
      throw new Error('Invalid Agent Bot target count.');
    }
    const ids = new Set<string>();
    const groupMode = readCollaborationMode(route.collaborationMode);
    const multiple = route.targets.length > 1;
    const partial = multiple && index?.partialTargets !== false;
    const existingOnly = route.targets.every(target => target && typeof target === 'object' && !Object.hasOwn(target, 'new'));
    const targets = route.targets.flatMap((target: Record<string, unknown>): RouteTarget[] => {
      if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('Invalid Agent Bot target.');
      const part = target.part;
      if (part === undefined ? multiple && (!existingOnly || !partial)
        : typeof part !== 'string' || !part.trim() || part.length > 60_000) {
        throw new Error('Each Agent Bot target must specify a valid part.');
      }
      if (Object.hasOwn(target, 'new')) {
        if (Object.hasOwn(target, 'activityId') || Object.hasOwn(target, 'intent') || !target.new || typeof target.new !== 'object') {
          throw new Error('Invalid new Agent Bot target.');
        }
        const speakerLabel = target.speakerLabel;
        if (speakerLabel !== undefined && (typeof speakerLabel !== 'string' || !speakerLabel.trim() || speakerLabel.length > 80)) {
          throw new Error('Invalid Agent Bot speaker label.');
        }
        const observedActivityIds = target.observedActivityIds;
        if (observedActivityIds !== undefined && (!Array.isArray(observedActivityIds) || observedActivityIds.length > 24
          || !observedActivityIds.every(id => typeof id === 'string' && candidates.some(activity => activity.id === id)))) {
          throw new Error('Invalid observed Agent Bot activity.');
        }
        return [{ new: readGoal(target.new as Record<string, unknown>), part: part as string | undefined,
          speakerLabel: speakerLabel?.trim(), collaborationMode: readCollaborationMode(target.collaborationMode),
          observedActivityIds: observedActivityIds && [...new Set(observedActivityIds)],
          context: readContext(target.context, undefined, index) }];
      }
      const id = target.activityId;
      if (typeof id !== 'string' || !id.trim() || id.length > 256 || (!partial && (ids.has(id) || !eligible(id)))) {
        throw new Error('Agent Bot decision did not name a distinct available activity.');
      }
      const intent = readIntent(target.intent);
      if (ids.has(id)) return [];
      ids.add(id);
      return [{ activityId: id, ...(intent && { intent }), part: part as string | undefined, context: readContext(target.context, id, index) }];
    });
    const moveInputIds = readMoves(route.moveInputIds);
    if (moveInputIds.length && (multiple || targets.length !== 1 || !('activityId' in targets[0]!))) {
      throw new Error('Agent Bot routing corrections need one existing target.');
    }
    const newTargets = targets.filter(target => 'new' in target);
    const firstTargetMode = newTargets.find(target => target.collaborationMode !== undefined)?.collaborationMode;
    const collaborationMode = groupMode ?? firstTargetMode ?? (newTargets.length > 1 && partial ? 'independent' : undefined);
    if (newTargets.some(target => target.collaborationMode !== undefined && target.collaborationMode !== collaborationMode)
      || (groupMode === undefined && collaborationMode !== undefined && collaborationMode !== 'independent'
        && newTargets.some(target => target.collaborationMode === undefined))) {
      throw new Error('Agent Bot collaboration mode must agree across the group.');
    }
    return {
      targets: targets.map(target => 'new' in target ? { ...target, collaborationMode } : target),
      moveInputIds,
    };
  }
  if (route.kind === 'question' || route.kind === 'project') {
    if (Object.hasOwn(route, 'intent')) throw new Error('Invalid new Agent Bot target.');
    return readGoal(route);
  }
  if (route.kind === 'append' && typeof route.activityId === 'string' &&
      eligible(route.activityId)) {
    const intent = readIntent(route.intent);
    return { kind: 'append', activityId: route.activityId, ...(intent && { intent }), moveInputIds: readMoves(route.moveInputIds) };
  }
  throw new Error('Agent Bot decision did not name an available activity.');
}

interface RoutedInput {
  input: Input;
  ports: AgentBotDuplexPorts;
  movedInputIds?: string[];
  target?: AgentBotInputTarget;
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
  conclusion?: string;
  project?: { activityId: string; sessionId: string; inputIds: string[] };
  recordProject(project: NonNullable<AgentBotDuplexRun['project']>): void;
  markToolStarted(): void;
}

export interface AgentBotDuplexPorts {
  sessionId: string;
  restorePending?(): Promise<{ input: Input; rootId?: string; targets?: AgentBotInputTarget[] }[]>;
  restoreActivities?(): Promise<{
    id: string;
    goal: string;
    conclusion?: string;
    status?: ActivityLifecycleStatus;
    projects?: ActivityProjectSummary[];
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
  selectPinnedContext?(
    input: Input,
    candidate: ActivitySummary,
    signal: AbortSignal,
    allActivities?: readonly ActivitySummary[],
  ): Promise<AgentBotRouteContext | undefined>;
  skip?(input: Input): Promise<void>;
  reserveReceipt?(input: Input, targets: readonly AgentBotInputTarget[]): Promise<boolean>;
  bind(input: Input, rootId: string, targets?: AgentBotInputTarget[], batchCandidates?: ReadonlyMap<string, 'available' | 'closing'>): Promise<void | AgentBotInputTarget[]>;
  run(batch: AgentBotDuplexRun, signal: AbortSignal): Promise<string | { statusText: string }>;
  publish(rootId: string, inputs: Input[], text: string, statusOnly?: true): Promise<{
    published: boolean; delegated: boolean; delivered: boolean;
  }>;
  settle(input: Input, rootId: string, result: 'completed' | 'failed' | 'interrupted', delegated?: boolean): Promise<void>;
  afterPublishSettle?(
    rootId: string,
    inputs: Input[],
    result: 'completed' | 'failed' | 'interrupted',
    delegated: boolean,
    idle: () => boolean,
  ): Promise<{ archived?: boolean } | void>;
  warn(error?: unknown): void;
}

interface Chat {
  admission: Promise<void>;
  routing: Promise<void>;
  controller: AbortController;
  activities: Map<string, Activity>;
  running: number;
  routingCount: number;
  restored?: boolean;
  restoredPending?: boolean;
}

const MAX_ACTIVE = 4;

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
    pendingInputs: activity.sealed || activity.toolStarted ? [] : activity.inputs.filter(entry => !entry.target?.part).slice(0, 8).map(({ input }) => ({
      id: input.clientId, text: capExtremeRoutingText(input.text || input.attachmentNames?.join(', ') || ''),
    })),
    conclusion: note,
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

export function createAgentBotDuplex() {
  const chats = new Map<string, Chat>();

  function chatFor(sessionId: string): Chat {
    const existing = chats.get(sessionId);
    if (existing) return existing;
    const chat = { admission: Promise.resolve(), routing: Promise.resolve(), activities: new Map<string, Activity>(),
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
    rootId?: string, targets?: AgentBotInputTarget[]) {
    chat.routingCount++;
    chat.routing = chat.routing.then(() => route(chat, input, ports, rootId, targets)).catch(ports.warn)
      .finally(() => { chat.routingCount--; });
  }

  const pump = (chat: Chat) => {
    for (const activity of chat.activities.values()) {
      if (chat.controller.signal.aborted || chat.running >= MAX_ACTIVE) return;
      if (activity.running || !activity.inputs.length) continue;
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
      const headIntent = activity.inputs[0]?.target?.intent;
      const split = headIntent || activity.inputs[0]?.input.receipt
        ? 1
        : activity.inputs.findIndex(entry => Boolean(entry.input.receipt || entry.target?.part || entry.target?.intent));
      const batch = activity.inputs.slice(0, split === -1 ? undefined : Math.max(1, split));
      const { ports } = batch[batch.length - 1]!;
      const inputs = batch.map(({ input, target }) => target?.part ? { ...input, part: target.part } : input);
      const version = activity.version;
      activity.toolStarted = false;
      if (headIntent) activity.closing = true;
      const runAbort = new AbortController();
      const executionSignal = AbortSignal.any([chat.controller.signal, runAbort.signal]);
      activity.runAbort = runAbort;
      let result: 'completed' | 'failed' | 'interrupted' = 'failed';
      let delegated = false;
      try {
        await ports.waitUntilReady(executionSignal);
        if (activity.version !== version) continue;
        const reply = await ports.run({
          rootId: activity.id, kind: activity.kind, goal: activity.goal, inputs,
          movedInputIds: batch.flatMap(entry => entry.movedInputIds ?? []),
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
        await drainRouting(chat);
        executionSignal.throwIfAborted();
        if (activity.version !== version) continue;
        activity.sealed = true;
        const text = typeof reply === 'string' ? reply : reply.statusText;
        const published = typeof reply === 'string'
          ? await ports.publish(activity.id, inputs, text)
          : await ports.publish(activity.id, inputs, text, true);
        delegated = published.delegated;
        if (published.delivered) {
          activity.conclusion = capExtremeRoutingText(text);
        }
        result = 'completed';
      } catch {
        if (activity.version !== version && !activity.sealed && !chat.controller.signal.aborted) continue;
        result = executionSignal.aborted ? 'interrupted' : 'failed';
      } finally {
        if (activity.runAbort === runAbort) activity.runAbort = undefined;
      }
      activity.lastOutcome = result;
      const settled = new Set(inputs.map(input => input.clientId));
      activity.inputs = activity.inputs.filter(({ input }) => !settled.has(input.clientId));
      for (const { input, ports: source } of batch) await source.settle(input, activity.id, result, delegated).catch(source.warn);
      if (ports.afterPublishSettle) {
        if (headIntent && result === 'completed' && !delegated) {
          await drainRouting(chat).catch(() => undefined);
        }
        const idle = () => !activity.inputs.length && !chat.routingCount && !chat.controller.signal.aborted;
        const after = await ports.afterPublishSettle(activity.id, inputs, result, delegated, idle).catch(error => {
          ports.warn(error);
          return undefined;
        });
        if (after?.archived) {
          chat.activities.delete(activity.id);
        }
      }
      if (headIntent) activity.closing = false;
      activity.sealed = false;
    }
  }

  async function route(chat: Chat, input: Input, ports: AgentBotDuplexPorts, alreadyBound?: string, restoredTargets?: AgentBotInputTarget[]) {
    let boundRoots = [input.clientId];
    try {
      const { signal } = chat.controller;
      await ports.waitUntilReady(signal);
      if (!chat.restored) {
        const restored = await ports.restoreActivities?.() ?? [];
        const projects = await ports.restoreProjects?.() ?? [];
        signal.throwIfAborted();
        for (const activity of restored) {
          if (!chat.activities.has(activity.id)) chat.activities.set(activity.id, {
            id: activity.id,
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
      }
      if (alreadyBound && !input.activityRootId && !chat.activities.has(alreadyBound)) chat.activities.set(alreadyBound, {
        id: alreadyBound, kind: 'question', goal: (input.text || input.attachmentNames?.join(', ') || '').slice(0, 240), pendingInputs: [],
        inputs: [], running: false, sealed: false, version: 0, toolStarted: false,
      });
      const candidates = new Map(chat.activities);
      if (!restoredTargets && !alreadyBound && input.activityRootId) {
        if (!ports.resolveTarget) throw new Error('The Agent Bot target is unavailable.');
        const resolved = await ports.resolveTarget(input.activityRootId);
        if (!candidates.has(input.activityRootId)) candidates.set(input.activityRootId, {
          id: input.activityRootId, goal: resolved.goal, project: resolved.project, conclusion: resolved.conclusion,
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
      let targets = restoredTargets;
      let moves: string[] = [];
      if (!targets) {
        const closingCandidates = new Map<string, Activity>();
        const appendableCandidates = new Map<string, Activity>();
        for (const [id, activity] of candidates) {
          if (isClosing(activity)) closingCandidates.set(id, activity);
          else if (!input.receipt || (id !== input.receipt.rootId && !activity.running && !activity.inputs.length)) {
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
        const intent = !alreadyBound && explicitRoot
          ? explicitActivityCancellation(input.text) ? 'cancel' : explicitCloseoutIntent(input.text)
          : undefined;
        const pinnedRoot = explicitRoot;
        const decision: Route = pinnedRoot ? { kind: 'append', activityId: pinnedRoot, intent, moveInputIds: [] }
          : await ports.decide(
            input,
            allOpenSummaries,
            signal,
            activeQuoted?.id,
            quotedContext,
          );
        const pinnedCandidate = pinnedRoot && !alreadyBound && !intent ? candidates.get(pinnedRoot) : undefined;
        const pinnedContext = pinnedCandidate && await ports.selectPinnedContext?.(
          input,
          summarizeActivity(pinnedCandidate),
          signal,
          allOpenSummaries,
        );
        const routes: RouteTarget[] = 'targets' in decision ? decision.targets
          : decision.kind === 'append' ? [{ activityId: decision.activityId, context: pinnedContext, ...(decision.intent && { intent: decision.intent }) }] : [{ new: decision }];
        moves = 'moveInputIds' in decision ? decision.moveInputIds : [];
        const batchCandidates = !pinnedRoot && !input.receipt && routes.length > 1
          ? new Map([...candidates.keys()].map(id => [id, appendableCandidates.has(id) ? 'available' : 'closing'] as const))
          : undefined;
        const shared = batchCandidates && routes.every(target => 'activityId' in target)
          && new Set(routes.map(target => target.part)).size === 1;
        const newRoutes = routes.filter(target => 'new' in target);
        const correlationId = newRoutes.length > 1 ? input.clientId : undefined;
        const rootIds = newRoutes.map((_, index) => index === 0 ? input.clientId
          : 'activity-' + createHash('sha256').update(JSON.stringify([input.clientId, index])).digest('hex').slice(0, 40));
        targets = routes.map(target => {
          const index = 'new' in target ? newRoutes.indexOf(target) : -1;
          const rootId = 'activityId' in target ? target.activityId : rootIds[index]!;
          return {
          rootId,
          ...('new' in target && {
            new: target.new, ...(rootId !== input.clientId && { rootInputId: input.clientId }), speakerLabel: target.speakerLabel,
            correlationId, collaborationMode: target.collaborationMode,
            observedActivityIds: target.collaborationMode === 'compete_and_review' && index === rootIds.length - 1
              ? [...new Set([...rootIds.slice(0, -1), ...target.observedActivityIds ?? []])]
              : target.observedActivityIds,
          }),
          ...('intent' in target && target.intent && { intent: target.intent === 'cancel'
            && (input.receipt || !permitsRoutedActivityCancellation(target.part ?? input.text)
              || (!shared && explicitRoot !== rootId && quoted?.id !== rootId
                && !namesCancellationTarget(target.part ?? input.text, candidates.get(rootId)?.goal ?? '')))
            ? undefined : target.intent }),
          part: target.part, context: target.context, state: 'running',
          };
        });
        const allowed = pinnedRoot ? candidates : appendableCandidates;
        if (!batchCandidates && routes.some(target => 'activityId' in target && !allowed.has(target.activityId))) {
          throw new Error('The selected activity is no longer available.');
        }
        await ports.waitUntilReady(signal);
        signal.throwIfAborted();
        if (!targets.length || (input.receipt && !await ports.reserveReceipt?.(input, targets))) {
          if (!ports.skip) throw new Error('Agent Bot cannot persist an empty decision.');
          await ports.skip(input);
          return;
        }
        if (!alreadyBound) {
          const bound = batchCandidates
            ? await ports.bind(input, targets[0]!.rootId, targets, batchCandidates)
            : await ports.bind(input, targets[0]!.rootId, targets);
          targets = bound ?? targets.filter(target => target.new || allowed.has(target.rootId));
        }
      }
      boundRoots = targets.map(target => target.rootId);
      signal.throwIfAborted();
      for (const binding of targets) {
        const target: Activity = chat.activities.get(binding.rootId) ?? candidates.get(binding.rootId) ?? {
          id: binding.rootId, kind: binding.new?.kind ?? 'question',
          goal: binding.new?.goal ?? (binding.part?.trim() || input.text || input.attachmentNames?.join(', ') || '').slice(0, 240),
          inputs: [], pendingInputs: [], running: false, sealed: false, version: 0, toolStarted: false,
        };
        if (target.inputs.some(entry => entry.input.clientId === input.clientId)) continue;
        if (binding.intent === 'cancel') {
          if (input.receipt || !permitsRoutedActivityCancellation(binding.part ?? input.text)) {
            await ports.settle(input, target.id, 'failed');
            continue;
          }
          target.runAbort?.abort();
          const withdrawn = target.inputs.splice(0);
          target.version++;
          target.inputs.unshift({ input, ports, target: binding });
          chat.activities.set(target.id, target);
          for (const entry of withdrawn) await entry.ports.settle(entry.input, target.id, 'interrupted').catch(entry.ports.warn);
          continue;
        }
        const movedInputIds: string[] = [];
        if (moves.length) {
          for (const activity of chat.activities.values()) {
            if (activity === target || activity.sealed || activity.toolStarted || activity.project) continue;
            const movable = activity.inputs.filter(entry => !entry.input.receipt && !entry.target?.part && !entry.target?.intent && moves.includes(entry.input.clientId));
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
        target.inputs.push({ input, ports, movedInputIds, target: binding });
        chat.activities.set(target.id, target);
      }
      pump(chat);
    } catch (error) {
      if (!chat.controller.signal.aborted) ports.warn(error);
      for (const root of boundRoots) {
        await ports.settle(input, root, chat.controller.signal.aborted ? 'interrupted' : 'failed').catch(ports.warn);
      }
      pump(chat);
    }
  }

  return {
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
        if (input && received !== 'duplicate') enqueueRoute(scope, input, ports);
      });
    },
    changeArchive(sessionId: string, rootId: string, archive: boolean,
      write: () => Promise<AgentBotActivityArchiveResult>) {
      const chat = chatFor(sessionId);
      return admit(chat, async () => {
        const activity = chat.activities.get(rootId);
        if (archive && (chat.routingCount || activity?.running || activity?.inputs.length)) return 'busy';
        const result = await write();
        if (archive && result === 'ok') chat.activities.delete(rootId);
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
        if (ongoing?.closing) await ongoing.runCompletion;
        await drainRouting(chat);
      }
      return admit(chat, async () => {
        const existing = chat.activities.get(rootId);
        if (chat.routingCount || existing?.running || existing?.inputs.length) return 'busy';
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
    beforeSend(runtime: LocalAgentRuntime): Promise<void>;
    complete(runtime: LocalAgentRuntime, meta: { compacted: boolean }): Promise<void>;
  },
): Promise<string> {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  stop.throwIfAborted();
  let runtime: LocalAgentRuntime | undefined;
  let text = '';
  let ended = false;
  let compacted = false;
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
        if (ended) return;
        if (type === 'tool_started') text = '';
        if (type === 'text' && typeof data === 'string') text = (text + data).slice(0, 192_000);
        if (type === 'turn_end') {
          ended = true;
          settle((data as { status?: string } | null)?.status === 'completed');
        }
      },
      invoke: invoke ?? (() => Promise.reject(new Error('The Agent Bot discriminator has no tools.'))),
    });
    stop.throwIfAborted();
    await observe?.beforeSend(runtime);
    stop.throwIfAborted();
    void runtime.call('send', { parts: [{ type: 'text', text: prompt }] }).catch(() => settle(false));
    if (!await terminal) throw new Error('Agent Bot model did not finish.');
    stop.throwIfAborted();
    if (observe) {
      const postTurnCompacted = await runtime.waitForCompaction?.(stop);
      stop.throwIfAborted();
      await observe.complete(runtime, { compacted: compacted || postTurnCompacted === true });
    }
    return text.trim();
  } finally {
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
