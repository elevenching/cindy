import type { ParallelBuddyInput as ParallelInput } from '../../shared/buddyParallelDm.js';
import type { HostToolRun, LocalAgentRuntime } from '../local-agent/server.js';

interface PreparedInput {
  /** The canonical message anchoring the execution, including any later inputs. */
  rootId: string;
  duplicate: boolean;
}

export interface ParallelExecutionPorts {
  /** Scoped to the owning account and canonical private chat. */
  sessionId: string;
  assertCurrent(): Promise<void>;
  prepare(input: ParallelInput, canAccept: (rootId: string) => boolean, isActive: (rootId: string) => boolean): Promise<PreparedInput>;
  context(rootId: string): Promise<string>;
  open(rootId: string, run: HostToolRun): Promise<LocalAgentRuntime>;
  markRunning(input: ParallelInput, rootId: string): Promise<void>;
  publish(input: ParallelInput, rootId: string, outcome: 'completed' | 'failed' | 'interrupted', text: string): Promise<void>;
  invoke(input: ParallelInput, name: string, args: Record<string, unknown>, assertTurn: () => void, duplex?: { rootId: string; inputIds: string[] }): Promise<unknown>;
  warn(): void;
}

const MAX_LIVE_RUNS = 4;
const MAX_INPUTS_PER_RUN = 8;
const MAX_REPLY_CHARS = 192_000;
const RUN_TIMEOUT_MS = 5 * 60_000;

interface Run {
  rootId: string;
  controller: AbortController;
  inputs: ParallelInput[];
  turn?: {
    input: ParallelInput;
    text: string;
    settled: boolean;
    settle(status: 'completed' | 'failed' | 'interrupted'): void;
  };
}

/** Admission is serialized per chat; a slow model never owns the admission lock. */
export function createBuddyParallelExecution() {
  const live = new Map<string, Set<Run>>();
  const admission = new Map<string, Promise<unknown>>();

  const execute = async (run: Run, ports: ParallelExecutionPorts) => {
    let runtime: LocalAgentRuntime | undefined;
    const { signal } = run.controller;
    const timeLimit = setTimeout(() => run.controller.abort(), RUN_TIMEOUT_MS);
    timeLimit.unref?.();
    try {
      const context = await ports.context(run.rootId);
      signal.throwIfAborted();
      runtime = await ports.open(run.rootId, {
        signal,
        emit: event => {
          const turn = run.turn;
          if (!turn || turn.settled || signal.aborted || !event || typeof event !== 'object') return;
          const { type, data } = event as { type?: string; data?: unknown };
          if (type === 'text' && typeof data === 'string') {
            turn.text = (turn.text + data).slice(0, MAX_REPLY_CHARS);
          }
          if (type === 'turn_end') {
            const status = (data as { status?: string } | null)?.status;
            turn.settle(status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed');
          }
        },
        invoke: async (name, args) => {
          const turn = run.turn;
          if (!turn) throw new Error('No current owner request.');
          const assertTurn = () => {
            signal.throwIfAborted();
            if (run.turn !== turn || turn.settled) throw new Error('The owner request has changed.');
          };
          await ports.assertCurrent();
          assertTurn();
          return ports.invoke(turn.input, name, args, assertTurn);
        },
      });
      let first = true;
      while (run.inputs.length) {
        signal.throwIfAborted();
        await ports.assertCurrent();
        signal.throwIfAborted();
        const input = run.inputs[0];
        await ports.markRunning(input, run.rootId);
        signal.throwIfAborted();
        let settle!: NonNullable<Run['turn']>['settle'];
        const terminal = new Promise<'completed' | 'failed' | 'interrupted'>(resolve => {
          settle = resolve;
        });
        const turn: NonNullable<Run['turn']> = { input, text: '', settled: false, settle: status => {
          if (turn.settled) return;
          turn.settled = true;
          settle(status);
        } };
        run.turn = turn;
        const interrupted = () => turn.settle('interrupted');
        signal.addEventListener('abort', interrupted, { once: true });
        // Some providers complete a send before returning, and others return
        // acceptance immediately. Only the terminal event settles accepted work.
        const parts = [...(first && context ? [{ type: 'text', text: context }] : []), { type: 'text', text: input.text }];
        first = false;
        void runtime.call('send', { parts })
          .catch(() => turn.settle('failed'));
        const outcome = await terminal;
        run.turn = undefined;
        signal.removeEventListener('abort', interrupted);
        await ports.publish(input, run.rootId, outcome, turn.text);
        run.inputs.shift();
      }
    } catch {
      for (const input of run.inputs) {
        await ports.publish(input, run.rootId, signal.aborted ? 'interrupted' : 'failed', '').catch(ports.warn);
      }
    } finally {
      clearTimeout(timeLimit);
      run.controller.abort();
      await runtime?.close().catch(ports.warn);
    }
  };

  return {
    abortAll() {
      for (const runs of live.values()) for (const run of runs) run.controller.abort();
    },
    submit(input: ParallelInput, ports: ParallelExecutionPorts) {
      const key = ports.sessionId;
      const pending = admission.get(key) ?? Promise.resolve();
      const accepting = pending.catch(() => {}).then(async () => {
        await ports.assertCurrent();
        const runs = live.get(key) ?? new Set<Run>();
        const available = (run: Run) => !run.controller.signal.aborted && run.inputs.length > 0;
        const canAppend = (rootId: string) => [...runs].some(run =>
          run.rootId === rootId && available(run) && run.inputs.length < MAX_INPUTS_PER_RUN);
        const result = await ports.prepare(input, rootId => canAppend(rootId) ||
          (rootId === input.clientId && runs.size < MAX_LIVE_RUNS),
          rootId => [...runs].some(run => run.rootId === rootId && available(run)));
        if (result.duplicate) return;
        const existing = [...runs].find(run => run.rootId === result.rootId && available(run));
        if (existing) {
          existing.inputs.push(input);
          return;
        }
        const run = { rootId: result.rootId, controller: new AbortController(), inputs: [input] };
        runs.add(run);
        live.set(key, runs);
        void execute(run, ports).finally(() => {
          runs.delete(run);
          if (runs.size === 0 && live.get(key) === runs) live.delete(key);
        }).catch(ports.warn);
      });
      admission.set(key, accepting);
      return accepting.finally(() => {
        if (admission.get(key) === accepting) admission.delete(key);
      });
    },
  };
}
