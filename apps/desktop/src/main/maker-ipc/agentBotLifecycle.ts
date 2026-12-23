import type {
  AgentBotActivityLifecycle, AgentBotLifecycleTrigger,
} from '../../shared/agentBotActivities.js';

export class AgentBotLifecycleInterrupted extends Error {
  constructor() {
    super('The Agent Bot lifecycle operation was interrupted.');
  }
}

export class AgentBotLifecycleFailure extends Error {
  constructor(readonly reason: string, message?: string) {
    super(message ?? reason);
  }
}

export interface AgentBotLifecycleRequest {
  parent: string;
  rootId: string;
  trigger: AgentBotLifecycleTrigger;
  intent: 'closeout' | 'archive_only';
  sourceMessageId?: string;
  ownerText?: string;
  publishReceipt: boolean;
  recoverCloseout?: true;
}

export interface AgentBotLifecycleContext {
  parent: string;
  rootId: string;
  request: AgentBotLifecycleRequest;
  record?: AgentBotActivityLifecycle;
}

export interface AgentBotLifecycleLoad {
  archived: boolean;
  lifecycle?: AgentBotActivityLifecycle;
}

export interface AgentBotLifecyclePorts {
  now(): number;
  assertCurrent(): void;
  load(context: AgentBotLifecycleContext): Promise<AgentBotLifecycleLoad>;
  persist(context: AgentBotLifecycleContext, record: AgentBotActivityLifecycle): Promise<boolean>;
  stopRemainingWork(context: AgentBotLifecycleContext): Promise<void>;
  cleanupViaActivity(context: AgentBotLifecycleContext): Promise<'done' | 'partial' | 'failed' | 'skipped'>;
  archiveHost(context: AgentBotLifecycleContext): Promise<{ ok: boolean; reason?: string }>;
  verifyArchived(context: AgentBotLifecycleContext): Promise<boolean>;
  publishReceipt(context: AgentBotLifecycleContext, record: AgentBotActivityLifecycle,
    kind: 'success' | 'failure', text: string): Promise<{ messageId?: string; publishedAt?: number }>;
  completeRequest?(context: AgentBotLifecycleContext, record: AgentBotActivityLifecycle): Promise<void>;
  failRequest?(context: AgentBotLifecycleContext, record: AgentBotActivityLifecycle, reason: string): Promise<void>;
  receiptText(context: AgentBotLifecycleContext, record: AgentBotActivityLifecycle): string | Promise<string>;
  failureText(context: AgentBotLifecycleContext, record: AgentBotActivityLifecycle, reason: string): string;
}

export interface AgentBotLifecycleResult {
  status: 'archived' | 'failed' | 'pending';
  record: AgentBotActivityLifecycle;
  text?: string;
  error?: string;
  alreadyArchived?: boolean;
  published?: boolean;
}

const RESUMABLE = new Set(['pending', 'cleaning', 'archiving']);

export function archiveLifecyclePrecondition(input: {
  intent: 'archive_only' | 'closeout';
  closeoutRevision?: string;
  closeout?: { phase: string; goalStatus?: 'completed' | 'incomplete'; items: readonly { state: string }[] };
  projects: readonly { phase: string; finishedAt?: number | null }[];
}): string | undefined {
  if (input.intent !== 'archive_only' || input.closeoutRevision) return;
  if (input.projects.length === 0 && !input.closeout) return;
  if (input.closeout?.phase !== 'completed' || input.closeout.goalStatus === 'incomplete'
    || (input.closeout?.items ?? []).some(item => item.state === 'pending')) return 'closeout_required';
  const activeProject = (phase: string) => phase !== 'completed' && phase !== 'failed';
  if (input.projects.some(project => activeProject(project.phase)
    || (input.closeout?.goalStatus !== 'completed' && (project.phase !== 'completed' || !project.finishedAt)))) {
    return 'closeout_required';
  }
}

export function isRecoverableStaleCloseout(input: {
  storedCloseout?: { phase: string; goalStatus?: string };
  hasCurrentCloseout: boolean;
  projects: readonly { phase: string; delivered: boolean; busy: boolean; ready: boolean }[];
  busy: boolean;
  unrouted: boolean;
  planMode: boolean;
}): boolean {
  if (input.hasCurrentCloseout || !input.storedCloseout) return false;
  if (input.storedCloseout.phase === 'completed' || input.storedCloseout.goalStatus === 'incomplete') return false;
  if (input.busy || input.unrouted || input.planMode || input.projects.length === 0) return false;
  return input.projects.every(project => !project.busy
    && (project.phase === 'completed' || project.phase === 'failed')
    && (project.phase !== 'completed' || project.delivered)
    && project.ready);
}

export function createAgentBotLifecycleCoordinator(ports: AgentBotLifecyclePorts) {
  const running = new Map<string, Promise<AgentBotLifecycleResult>>();

  const execute = async (request: AgentBotLifecycleRequest): Promise<AgentBotLifecycleResult> => {
    ports.assertCurrent();
    const base: AgentBotLifecycleContext = { parent: request.parent, rootId: request.rootId, request };
    const state = await ports.load(base);
    const now = ports.now();
    const existing = state.lifecycle;
    if (state.archived) {
      let record: AgentBotActivityLifecycle = existing ?? {
        version: 1, rootId: request.rootId, goal: 'archive', phase: 'archived',
        requestId: request.sourceMessageId ?? 'already-archived:' + request.rootId,
        trigger: request.trigger, cleanup: request.intent === 'closeout',
        ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
        ...(request.ownerText ? { ownerText: request.ownerText } : {}),
        requestedAt: now, updatedAt: now, attempts: 1,
      };
      const context: AgentBotLifecycleContext = { ...base, record };
      let published = false;
      if (request.publishReceipt && !record.receiptPublishedAt) {
        const text = await ports.receiptText(context, record);
        try {
          const receipt = await ports.publishReceipt(context, record, 'success', text);
          record = {
            ...record, phase: 'archived', updatedAt: ports.now(),
            receiptPublishedAt: receipt.publishedAt ?? ports.now(),
            ...(receipt.messageId ? { receiptMessageId: receipt.messageId } : {}),
          };
          published = true;
        } catch (error) {
          if (error instanceof AgentBotLifecycleInterrupted) return { status: 'pending', record };
          return { status: 'pending', record };
        }
      } else if (record.phase !== 'archived') {
        record = { ...record, phase: 'archived', updatedAt: ports.now() };
      }
      await ports.persist({ ...base, record }, record);
      return { status: 'archived', record, alreadyArchived: true, published,
        text: await ports.receiptText({ ...base, record }, record) };
    }
    const resume = Boolean(existing && RESUMABLE.has(existing.phase));
    let record: AgentBotActivityLifecycle = resume && existing
      ? { ...existing, updatedAt: now, attempts: existing.attempts + 1, error: undefined }
      : {
        version: 1, rootId: request.rootId, goal: 'archive', phase: 'pending',
        requestId: request.sourceMessageId ?? 'lifecycle:' + now,
        trigger: request.trigger, cleanup: request.intent === 'closeout',
        ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
        ...(request.ownerText ? { ownerText: request.ownerText } : {}),
        requestedAt: now, updatedAt: now, attempts: existing ? existing.attempts + 1 : 1,
      };
    let context: AgentBotLifecycleContext = { ...base, record };
    const persist = async (next: AgentBotActivityLifecycle) => {
      record = next;
      context = { ...base, record };
      const written = await ports.persist(context, record).catch(error => {
        if (error instanceof AgentBotLifecycleInterrupted) throw error;
        return false;
      });
      if (!written) throw new AgentBotLifecycleFailure('changed', 'The activity lifecycle state could not be saved.');
    };
    try {
      await persist(record);
      await ports.stopRemainingWork(context);
      await persist({ ...record, phase: 'cleaning', updatedAt: ports.now() });
      if ((record.cleanup || request.recoverCloseout === true) && request.trigger !== 'recovery') {
        try {
          await ports.cleanupViaActivity(context);
        } catch (error) {
          if (error instanceof AgentBotLifecycleInterrupted) throw error;
        }
      }
      await persist({ ...record, phase: 'archiving', updatedAt: ports.now() });
      const archived = await ports.archiveHost(context);
      if (!archived.ok) throw new AgentBotLifecycleFailure(archived.reason ?? 'archiving', archived.reason);
      if (!await ports.verifyArchived(context)) throw new AgentBotLifecycleFailure('verify', 'Archive verification failed.');
      let text = await ports.receiptText(context, record);
      if (request.publishReceipt) {
        try {
          const receipt = await ports.publishReceipt(context, record, 'success', text);
          record = {
            ...record, receiptPublishedAt: receipt.publishedAt ?? ports.now(),
            ...(receipt.messageId ? { receiptMessageId: receipt.messageId } : {}),
          };
        } catch (error) {
          if (error instanceof AgentBotLifecycleInterrupted) {
            return { status: 'pending', record: { ...record, updatedAt: ports.now() } };
          }
          throw new AgentBotLifecycleFailure('receipt', error instanceof Error ? error.message : 'receipt');
        }
      }
      await persist({ ...record, phase: 'archived', error: undefined, updatedAt: ports.now() });
      if (request.trigger === 'recovery' && record.sourceMessageId) {
        await ports.completeRequest?.(context, record).catch(() => undefined);
      }
      return { status: 'archived', record, text, published: request.publishReceipt };
    } catch (error) {
      if (error instanceof AgentBotLifecycleInterrupted) {
        return { status: 'pending', record };
      }
      const reason = error instanceof AgentBotLifecycleFailure ? error.reason
        : error instanceof Error && error.message ? error.message : 'failed';
      const failed: AgentBotActivityLifecycle = { ...record, phase: 'failed', error: reason, updatedAt: ports.now() };
      context = { ...base, record: failed };
      await ports.persist(context, failed).catch(() => false);
      const text = ports.failureText(context, failed, reason);
      if (request.publishReceipt && record.trigger !== 'button') {
        await ports.publishReceipt(context, failed, 'failure', text).catch(() => undefined);
      }
      if (request.trigger === 'recovery' && failed.sourceMessageId) {
        await ports.failRequest?.(context, failed, reason).catch(() => undefined);
      }
      return { status: 'failed', record: failed, error: reason, text };
    }
  };

  return {
    run(request: AgentBotLifecycleRequest): Promise<AgentBotLifecycleResult> {
      const key = JSON.stringify([request.parent, request.rootId]);
      const active = running.get(key);
      if (active) return active;
      const promise = execute(request).finally(() => {
        if (running.get(key) === promise) running.delete(key);
      });
      running.set(key, promise);
      return promise;
    },
    isRunning(parent: string, rootId: string) {
      return running.has(JSON.stringify([parent, rootId]));
    },
  };
}
