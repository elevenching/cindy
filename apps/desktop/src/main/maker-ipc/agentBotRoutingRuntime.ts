import type { HostToolRun, LocalAgentRuntime } from '../local-agent/server.js';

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
  timer?: ReturnType<typeof setTimeout>;
  compacted: boolean;
  prepared: boolean;
  touched: number;
}

export function createAgentBotRoutingRuntimePool() {
  const entries = new Map<string, Entry>();
  const idleMs = 75_000;
  const close = async (key: string, entry: Entry) => {
    if (entries.get(key) === entry) entries.delete(key);
    clearTimeout(entry.timer);
    entry.controller.abort();
    await entry.opening.then(runtime => runtime.close()).catch(() => {});
  };
  const retain = (key: string, entry: Entry) => {
    entry.touched = Date.now();
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void close(key, entry), idleMs);
    entry.timer.unref();
  };
  const begin = async (key: string, open: Open, prepared: boolean) => {
    if (entries.size >= 4) {
      const idle = [...entries].filter(([, entry]) => !entry.active)
        .sort((a, b) => a[1].touched - b[1].touched)[0];
      if (!idle) return undefined;
      await close(...idle);
    }
    if (entries.has(key)) return undefined;
    const controller = new AbortController();
    const entry: Entry = {
      controller, compacted: false, prepared, touched: Date.now(),
      opening: Promise.resolve().then(() => open({
        signal: controller.signal,
        invoke: () => Promise.reject(new Error('The Agent Bot discriminator has no tools.')),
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
    async open(key: string, resume: string | undefined, host: HostToolRun, open: Open): Promise<LocalAgentRuntime> {
      host.signal.throwIfAborted();
      let entry = entries.get(key);
      if (entry?.active) throw new Error('The Agent Bot discriminator is already in use.');
      const warm = Boolean(entry && (entry.prepared ? !resume : resume && entry.runtime?.id === resume));
      if (entry && !warm) {
        await close(key, entry);
        entry = undefined;
      }
      const held = entry ?? await begin(key, open, false);
      if (!held) return open(host);
      clearTimeout(held.timer);
      held.prepared = false;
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
        await close(key, held);
        throw error;
      }
      return {
        routingRuntime: warm ? resume ? 'pooled' : 'prepared' : runtime.resumed ? 'resumed' : 'fresh',
        get id() { return runtime.id; },
        get resumed() { return Boolean(warm && resume) || runtime.resumed; },
        call: (method, params) => runtime.call(method, params),
        waitForCompaction: async () => held.compacted,
        close: async () => {
          host.signal.removeEventListener('abort', abort);
          if (held.active !== active) return;
          held.active = undefined;
          if (!active.completed || host.signal.aborted || entries.get(key) !== held) await close(key, held);
          else retain(key, held);
        },
      };
    },
    takeCompaction(key: string) {
      const entry = entries.get(key);
      if (!entry?.compacted) return false;
      entry.compacted = false;
      return true;
    },
    prewarm(key: string, open: Open) {
      if (entries.has(key)) return;
      void begin(key, open, true).then(async entry => {
        if (!entry) return;
        if (!entry.active) retain(key, entry);
        await entry.opening;
      }).catch(() => {});
    },
    reset() {
      for (const [key, entry] of entries) void close(key, entry);
    },
  };
}

export class AgentBotRoutingOpenTimeout extends Error {}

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
