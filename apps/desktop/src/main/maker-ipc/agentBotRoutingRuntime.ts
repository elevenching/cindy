import type { HostToolRun, LocalAgentRuntime } from '../local-agent/server.js';

export type AgentBotRoutingRuntime = LocalAgentRuntime & { prepareNextBatch?(): void };

type Open = (host: HostToolRun) => Promise<LocalAgentRuntime>;

interface Lease {
  host: HostToolRun;
  completed: boolean;
}

interface Entry {
  controller: AbortController;
  opening: Promise<LocalAgentRuntime>;
  runtime?: LocalAgentRuntime;
  active?: Lease;
  prepared?: { identity: string; resume?: string };
  timer?: ReturnType<typeof setTimeout>;
  compacted: boolean;
  touched: number;
  created: number;
}

const pinRecentDiscriminator = true;
const lifetimeMs = 3 * 60 * 60_000;

function reusable(entry: Entry, resume?: string) {
  try {
    return Boolean(resume && !entry.controller.signal.aborted && entry.runtime?.id === resume
      && (!pinRecentDiscriminator || Date.now() - entry.created < lifetimeMs)
      && (entry.runtime.isHealthy?.() ?? true));
  } catch {
    return false;
  }
}

export function createAgentBotRoutingRuntimePool() {
  const entries = new Map<string, Entry>();
  const idleMs = pinRecentDiscriminator ? 5 * 60_000 : 75_000;
  let pinned: Entry | undefined;
  const close = async (key: string, entry: Entry) => {
    if (entries.get(key) === entry) entries.delete(key);
    clearTimeout(entry.timer);
    if (pinned === entry) pinned = undefined;
    if (entry.controller.signal.aborted) return;
    entry.controller.abort();
    await entry.opening.then(runtime => runtime.close()).catch(() => {});
  };
  const schedule = (key: string, entry: Entry) => {
    clearTimeout(entry.timer);
    const expires = Math.min(entry === pinned ? Infinity : entry.touched + idleMs,
      pinRecentDiscriminator ? entry.created + lifetimeMs : Infinity);
    entry.timer = setTimeout(() => void close(key, entry), Math.max(0, expires - Date.now()));
    entry.timer.unref();
  };
  const retain = (key: string, entry: Entry) => {
    entry.touched = Date.now();
    if (pinRecentDiscriminator && pinned !== entry) {
      const previous = pinned;
      pinned = entry;
      for (const [id, other] of entries) {
        if (other === previous && !other.active) schedule(id, other);
      }
    }
    schedule(key, entry);
  };
  const expirePrepared = (key: string, entry: Entry) => {
    entry.timer = setTimeout(() => void close(key, entry), 60_000);
    entry.timer.unref();
  };
  const begin = async (key: string, open: Open, prepared?: Entry['prepared']) => {
    if (entries.size >= 4) {
      const idle = [...entries].filter(([, entry]) => !entry.active && entry !== pinned)
        .sort((a, b) => a[1].touched - b[1].touched)[0];
      if (!idle) return undefined;
      await close(...idle);
    }
    if (entries.has(key)) return undefined;
    const controller = new AbortController();
    const entry: Entry = {
      controller, prepared, compacted: false, created: Date.now(), touched: Date.now(),
      opening: Promise.resolve().then(() => open({
        signal: controller.signal,
        invoke: (name, args) => {
          const active = entry.active;
          if (!active) return Promise.reject(new Error('No active Agent Bot routing turn.'));
          return active.host.invoke(name, args);
        },
        emit: event => {
          const { type, data } = (event ?? {}) as { type?: string; data?: { status?: string } };
          const active = entry.active;
          if (type === 'compacted') entry.compacted = true;
          if (type === 'turn_end' && active) active.completed = data?.status === 'completed';
          active?.host.emit(event);
        },
      })).then(runtime => {
        entry.runtime = runtime;
        return runtime;
      }).catch(error => {
        if (entries.get(key) === entry) entries.delete(key);
        clearTimeout(entry.timer);
        throw error;
      }),
    };
    entries.set(key, entry);
    return entry;
  };
  return {
    async prepare(key: string, resume: string | undefined, identity: string, open: Open) {
      if (entries.has(key) || entries.size >= 4) return;
      const entry = await begin(key, open, { identity, resume });
      if (!entry) return;
      if (!entry.active && entries.get(key) === entry) expirePrepared(key, entry);
      await entry.opening;
    },
    async open(key: string, resume: string | undefined, host: HostToolRun, open: Open, identity?: string): Promise<AgentBotRoutingRuntime> {
      host.signal.throwIfAborted();
      let entry = entries.get(key);
      if (entry?.active) throw new Error('The Agent Bot discriminator is already in use.');
      const prepared = Boolean(entry?.prepared && entry.prepared.identity === identity && entry.prepared.resume === resume
        && !entry.controller.signal.aborted && (!entry.runtime || reusable(entry, entry.runtime.id)));
      const warm = Boolean(entry && !entry.prepared && reusable(entry, resume));
      if (entry && !warm && !prepared) {
        await close(key, entry);
        entry = undefined;
      }
      const held = entry ?? await begin(key, open);
      if (!held) return open(host);
      clearTimeout(held.timer);
      held.prepared = undefined;
      const active = { host, completed: false };
      held.active = active;
      const abort = () => void close(key, held);
      host.signal.addEventListener('abort', abort, { once: true });
      if (host.signal.aborted) abort();
      let runtime: LocalAgentRuntime;
      try {
        runtime = await held.opening;
        host.signal.throwIfAborted();
      } catch (error) {
        host.signal.removeEventListener('abort', abort);
        const retry = prepared && !held.controller.signal.aborted;
        await close(key, held);
        if (retry && !host.signal.aborted) return open(host);
        throw error;
      }
      let unused = true;
      let nextBatch = false;
      return {
        routingRuntime: prepared ? 'prepared' : warm ? 'pooled' : runtime.resumed ? 'resumed' : 'fresh',
        get id() { return runtime.id; },
        get resumed() { return Boolean(warm && resume) || runtime.resumed; },
        call(method, params) {
          unused = false;
          return runtime.call(method, params);
        },
        prepareNextBatch() { nextBatch = true; },
        waitForCompaction: async () => held.compacted,
        close: async () => {
          host.signal.removeEventListener('abort', abort);
          if (held.active !== active) return;
          held.active = undefined;
          if (host.signal.aborted || entries.get(key) !== held) return close(key, held);
          if (nextBatch && unused && identity && !resume && !runtime.resumed && reusable(held, runtime.id)) {
            held.prepared = { identity };
            expirePrepared(key, held);
          } else if (active.completed) retain(key, held);
          else await close(key, held);
        },
      };
    },
    takeCompaction(key: string) {
      const entry = entries.get(key);
      if (!entry?.compacted) return false;
      entry.compacted = false;
      return true;
    },
    reset() {
      for (const [key, entry] of entries) void close(key, entry);
    },
  };
}

export class AgentBotRoutingUnavailable extends Error {}

export class AgentBotRouterModelUnavailable extends AgentBotRoutingUnavailable {
  constructor(readonly model: string, readonly clarification?: string) {
    super('The configured Agent Bot main-chat model is unavailable.');
  }
}

export class AgentBotRoutingOpenTimeout extends AgentBotRoutingUnavailable {}

export class AgentBotModelSwitchUnavailable extends Error {
  constructor(readonly failure: unknown) {
    super(failure instanceof Error ? failure.message : String(failure));
  }
}

export async function openAgentBotRoutingRuntime(open: Open, host: HostToolRun, timeoutMs?: number) {
  host.signal.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([host.signal, controller.signal]);
  const timer = timeoutMs ? setTimeout(() => {
    controller.abort(new AgentBotRoutingOpenTimeout('The Agent Bot discriminator did not open in time.'));
  }, timeoutMs) : undefined;
  timer?.unref();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const opening = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return open({ ...host, signal });
  });
  try {
    return await Promise.race([opening, cancelled.promise]);
  } catch (error) {
    if (signal.aborted) void opening.then(runtime => runtime.close()).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
