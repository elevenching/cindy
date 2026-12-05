export type NativeActivityTerminal = { outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted'; outputId?: string };

interface Waiter {
  inputId: string;
  finish(value: NativeActivityTerminal): void;
}

/** A terminal notification only wakes the exact accepted turn's caller. */
export function createNativeActivityTurnWaiters() {
  const active = new Map<string, Waiter>();

  return {
    settle(sessionId: string, inputIds: readonly string[] | undefined, terminal: NativeActivityTerminal) {
      const waiter = active.get(sessionId);
      if (waiter && inputIds?.includes(waiter.inputId)) waiter.finish(terminal);
    },
    async wait(sessionId: string, inputId: string, signal: AbortSignal, deliver: () => Promise<void>) {
      if (active.has(sessionId)) throw new Error('The Agent Bot activity already has an active turn.');
      const until = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
      until.throwIfAborted();
      let finish!: Waiter['finish'];
      const terminal = new Promise<NativeActivityTerminal>(resolve => { finish = resolve; });
      const entry = { inputId, finish };
      const abort = () => finish({ outcome: 'interrupted' });
      active.set(sessionId, entry);
      until.addEventListener('abort', abort, { once: true });
      try {
        await deliver();
        return await terminal;
      } finally {
        until.removeEventListener('abort', abort);
        if (active.get(sessionId) === entry) active.delete(sessionId);
      }
    },
  };
}
