import { setTimeout as delay } from 'node:timers/promises';
import type { HostToolRun, LocalAgentRuntime } from '../local-agent/server.js';
import type { ParallelBuddyInput } from '../../shared/buddyParallelDm.js';

import {
  deriveActivityLifecycleStatus,
  type ActivityLifecycleStatus,
  type ActivityProjectSummary,
} from './agentBotActivityPolicy.js';

export type { ActivityLifecycleStatus, ActivityProjectSummary };
export type ActivityKind = 'question' | 'project';
type Input = ParallelBuddyInput;

/** Only the final native turn in an unpublished batch supplies the public reply. */
export function agentBotMergedReplyInstruction(inputs: readonly Input[], lastInputId: string): string {
  if (inputs.length < 2 || inputs.at(-1)?.clientId !== lastInputId) return '';
  const earlier = inputs.slice(0, -1).map(({ text, attachmentNames }, index) => ({
    request: index + 1, text, ...(attachmentNames?.length && { attachmentNames }),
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
}

export type Route =
  | { kind: ActivityKind; goal: string }
  | { kind: 'append'; activityId: string; moveInputIds: string[] };

export function readAgentBotRoute(text: string, candidates: readonly ActivitySummary[]): Route {
  const source = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(source);
  const raw: unknown = JSON.parse(fenced?.[1] ?? source);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid Agent Bot decision.');
  const route = raw as Record<string, unknown>;
  if (route.kind === 'question' || route.kind === 'project') {
    if (typeof route.goal !== 'string' || !route.goal.trim() || route.goal.length > 240) {
      throw new Error('Invalid Agent Bot activity goal.');
    }
    return { kind: route.kind, goal: route.goal.trim() };
  }
  if (route.kind === 'append' && typeof route.activityId === 'string' &&
      candidates.some(activity => activity.id === route.activityId)) {
    const moves = route.moveInputIds ?? [];
    if (!Array.isArray(moves) || moves.length > 8 || !moves.every(id => typeof id === 'string')) {
      throw new Error('Invalid Agent Bot routing correction.');
    }
    return { kind: 'append', activityId: route.activityId, moveInputIds: [...new Set(moves)] };
  }
  throw new Error('Agent Bot decision did not name an available activity.');
}

interface RoutedInput {
  input: Input;
  ports: AgentBotDuplexPorts;
  movedInputIds?: string[];
}

interface Activity extends ActivitySummary {
  inputs: RoutedInput[];
  running: boolean;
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
  inputs: Input[];
  movedInputIds: string[];
  conclusion?: string;
  project?: { activityId: string; sessionId: string; inputIds: string[] };
  recordProject(project: NonNullable<AgentBotDuplexRun['project']>): void;
  markToolStarted(): void;
}

export interface AgentBotDuplexPorts {
  sessionId: string;
  restorePending?(): Promise<{ input: Input; rootId?: string }[]>;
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
    conclusion?: string;
    status?: ActivityLifecycleStatus;
    projects?: ActivityProjectSummary[];
  } | undefined>;
  decide(input: Input, activities: readonly ActivitySummary[], signal: AbortSignal, quotedActivityId?: string): Promise<Route>;
  bind(input: Input, rootId: string): Promise<void>;
  run(batch: AgentBotDuplexRun, signal: AbortSignal): Promise<string>;
  publish(rootId: string, inputs: Input[], text: string): Promise<boolean | void>;
  settle(input: Input, rootId: string, result: 'completed' | 'failed' | 'interrupted'): Promise<void>;
  warn(error?: unknown): void;
}

interface Chat {
  admission: Promise<void>;
  routing: Promise<void>;
  controller: AbortController;
  activities: Map<string, Activity>;
  running: number;
  restored?: boolean;
  restoredPending?: boolean;
}

const MAX_ACTIVE = 4;
const MAX_RECENT = 12;

function summaries(chat: Chat, pinnedActivityId?: string): ActivitySummary[] {
  const active = [...chat.activities.values()].filter(activity => activity.running || activity.inputs.length > 0);
  const recent = [...chat.activities.values()].filter(activity => !activity.running && !activity.inputs.length).slice(-MAX_RECENT);
  const combined = [...active, ...recent];
  const pinned = pinnedActivityId ? chat.activities.get(pinnedActivityId) : undefined;
  if (pinned && !combined.some(activity => activity.id === pinned.id)) {
    combined.push(pinned);
  }
  return combined.map(activity => ({
    id: activity.id,
    kind: activity.kind,
    goal: activity.goal,
    status: deriveActivityLifecycleStatus({
      running: activity.running,
      hasPendingInputs: activity.inputs.length > 0,
      hasConclusion: Boolean(activity.conclusion),
      lastOutcome: activity.lastOutcome,
      projects: activity.projects,
    }),
    pendingInputs: activity.sealed || activity.toolStarted ? [] : activity.inputs.slice(0, 8).map(({ input }) => ({
      id: input.clientId, text: (input.text || input.attachmentNames?.join(', ') || '').slice(0, 800),
    })),
    conclusion: activity.conclusion,
    ...(activity.projects?.length ? { projects: activity.projects } : {}),
  }));
}

/** Main-process routing and execution belong to the private chat, not to a renderer. */
export function createAgentBotDuplex() {
  const chats = new Map<string, Chat>();

  const pump = (chat: Chat) => {
    for (const activity of chat.activities.values()) {
      if (chat.controller.signal.aborted || chat.running >= MAX_ACTIVE) return;
      if (activity.running || !activity.inputs.length) continue;
      activity.running = true;
      chat.running++;
      void execute(chat, activity).finally(() => {
        activity.running = false;
        chat.running--;
        const idle = [...chat.activities.values()].filter(value => !value.running && !value.inputs.length);
        for (const value of idle.slice(0, Math.max(0, idle.length - MAX_RECENT))) chat.activities.delete(value.id);
        pump(chat);
      }).catch(activity.inputs[0]?.ports.warn ?? (() => {}));
    }
  };

  async function execute(chat: Chat, activity: Activity) {
    while (activity.inputs.length && !chat.controller.signal.aborted) {
      const batch = activity.inputs.slice();
      const { ports } = batch[batch.length - 1]!;
      const inputs = batch.map(({ input }) => input);
      const version = activity.version;
      activity.toolStarted = false;
      let result: 'completed' | 'failed' | 'interrupted' = 'failed';
      try {
        await ports.waitUntilReady(chat.controller.signal);
        if (activity.version !== version) continue;
        const text = await ports.run({
          rootId: activity.id, kind: activity.kind, goal: activity.goal, inputs,
          movedInputIds: batch.flatMap(entry => entry.movedInputIds ?? []),
          conclusion: activity.conclusion, project: activity.project,
          recordProject: project => { activity.project = project; },
          markToolStarted: () => {
            chat.controller.signal.throwIfAborted();
            if (activity.version !== version || activity.sealed) throw new Error('The Agent Bot draft changed.');
            activity.toolStarted = true;
          },
        }, chat.controller.signal);
        // Inputs already in the timeline get a routing decision before the draft
        // can seal. Waiting on a snapshot of routing never waits for another model's answer.
        let routing: Promise<void>;
        do {
          routing = chat.routing;
          await routing;
          chat.controller.signal.throwIfAborted();
        } while (routing !== chat.routing);
        // Append and sealing are synchronous decisions in the same host event loop.
        // An earlier append invalidates a draft, including an already returned model result.
        if (activity.version !== version) continue;
        if (!text.trim()) throw new Error('The Agent Bot activity returned no result.');
        activity.sealed = true;
        const published = await ports.publish(activity.id, inputs, text);
        if (published !== false) {
          activity.conclusion = text.slice(0, 1200);
        }
        result = 'completed';
      } catch {
        if (activity.version !== version && !activity.sealed && !chat.controller.signal.aborted) continue;
        result = chat.controller.signal.aborted ? 'interrupted' : 'failed';
      }
      activity.lastOutcome = result;
      const settled = new Set(inputs.map(input => input.clientId));
      activity.inputs = activity.inputs.filter(({ input }) => !settled.has(input.clientId));
      for (const { input, ports: source } of batch) await source.settle(input, activity.id, result).catch(source.warn);
      activity.sealed = false;
    }
  }

  async function route(chat: Chat, input: Input, ports: AgentBotDuplexPorts, alreadyBound?: string) {
    let boundRoot = input.clientId;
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
      if (input.activityRootId) {
        if (!ports.resolveTarget) throw new Error('The Agent Bot target is unavailable.');
        const resolved = await ports.resolveTarget(input.activityRootId);
        if (!chat.activities.has(input.activityRootId)) chat.activities.set(input.activityRootId, {
          id: input.activityRootId, goal: resolved.goal, project: resolved.project, conclusion: resolved.conclusion,
          kind: resolved.project ? 'project' : 'question', pendingInputs: [], inputs: [],
          running: false, sealed: false, version: 0, toolStarted: false,
        });
      }
      const explicitRoot = input.activityRootId ?? alreadyBound;
      const quoted = !explicitRoot && input.replyToClientId && ports.resolveQuotedActivity
        ? await ports.resolveQuotedActivity(input)
        : undefined;
      if (quoted) {
        const existingQuoted = chat.activities.get(quoted.id);
        if (!existingQuoted) {
          chat.activities.set(quoted.id, {
            id: quoted.id,
            goal: quoted.goal,
            conclusion: quoted.conclusion,
            ...(quoted.status === 'failed' ? { lastOutcome: 'failed' as const } : {}),
            ...(quoted.projects?.length ? { projects: quoted.projects } : {}),
            kind: quoted.projects?.length ? 'project' : 'question',
            pendingInputs: [], inputs: [], running: false, sealed: false, version: 0, toolStarted: false,
          });
        } else {
          if (!existingQuoted.conclusion && quoted.conclusion) existingQuoted.conclusion = quoted.conclusion;
          if (!existingQuoted.projects?.length && quoted.projects?.length) existingQuoted.projects = quoted.projects;
        }
      }
      const decision: Route = explicitRoot ? { kind: 'append', activityId: explicitRoot, moveInputIds: [] }
        : await ports.decide(input, summaries(chat, quoted?.id), signal, quoted?.id);
      await ports.waitUntilReady(signal);
      signal.throwIfAborted();
      const existing = decision.kind === 'append' ? chat.activities.get(decision.activityId) : undefined;
      if (decision.kind === 'append' && !existing) throw new Error('The selected activity is no longer available.');
      const target = existing ?? (decision.kind !== 'append' ? {
        id: input.clientId, kind: decision.kind, goal: decision.goal,
        inputs: [], pendingInputs: [], running: false, sealed: false, version: 0, toolStarted: false,
      } satisfies Activity : undefined);
      if (!target) throw new Error('The Agent Bot target is unavailable.');
      await ports.bind(input, target.id);
      boundRoot = target.id;
      signal.throwIfAborted();
      const movedInputIds: string[] = [];
      if (decision.kind === 'append') {
        const moves = new Set(decision.moveInputIds);
        for (const activity of chat.activities.values()) {
          if (activity === target || activity.sealed || activity.toolStarted || activity.project) continue;
          const movable = activity.inputs.filter(({ input: source }) => moves.has(source.clientId));
          for (const entry of movable) {
            // Invalidate the draft before the durable write can yield.
            activity.inputs = activity.inputs.filter(value => value !== entry);
            activity.version++;
            try {
              await entry.ports.bind(entry.input, target.id);
              target.inputs.push(entry);
              movedInputIds.push(entry.input.clientId);
              if (!target.sealed) target.version++;
            } catch {
              activity.inputs.unshift(entry);
              throw new Error('Could not update the Agent Bot input binding.');
            }
          }
        }
      }
      if (!target.sealed) target.version++;
      target.inputs.push({ input, ports, movedInputIds });
      chat.activities.set(target.id, target);
      pump(chat);
    } catch (error) {
      if (!chat.controller.signal.aborted) ports.warn(error);
      await ports.settle(input, boundRoot, chat.controller.signal.aborted ? 'interrupted' : 'failed').catch(ports.warn);
      pump(chat);
    }
  }

  return {
    async submit(input: Input | undefined, ports: AgentBotDuplexPorts, restoreSelection = false) {
      let chat = chats.get(ports.sessionId);
      if (!chat) {
        chat = { admission: Promise.resolve(), routing: Promise.resolve(), activities: new Map(),
          controller: new AbortController(), running: 0 };
        chats.set(ports.sessionId, chat);
      }
      const scope = chat;
      const admission = scope.admission.then(async () => {
        scope.controller.signal.throwIfAborted();
        const received = input ? await ports.receive(input) : undefined;
        if (!scope.restoredPending || restoreSelection) {
          const pending = await ports.restorePending?.() ?? [];
          scope.restoredPending = true;
          for (const entry of pending) {
            if (entry.input.clientId === input?.clientId && received !== 'duplicate') continue;
            scope.routing = scope.routing.then(() => route(scope, entry.input, ports, entry.rootId)).catch(ports.warn);
          }
        }
        if (input && received !== 'duplicate') scope.routing = scope.routing.then(() => route(scope, input, ports)).catch(ports.warn);
      });
      scope.admission = admission.catch(() => {});
      await admission;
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
  observe?: { beforeSend(runtime: LocalAgentRuntime): Promise<void>; complete(runtime: LocalAgentRuntime): Promise<void> },
): Promise<string> {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  stop.throwIfAborted();
  let runtime: LocalAgentRuntime | undefined;
  let text = '';
  let ended = false;
  let settle!: (value: boolean) => void;
  const terminal = new Promise<boolean>(resolve => { settle = resolve; });
  const abort = () => settle(false);
  stop.addEventListener('abort', abort, { once: true });
  try {
    runtime = await open({
      signal: stop,
      emit: event => {
        if (ended || !event || typeof event !== 'object' || stop.aborted) return;
        const { type, data } = event as { type?: string; data?: unknown };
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
    await observe?.complete(runtime);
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
