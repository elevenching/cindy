export type NativeActivityTerminal = { outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted'; outputId?: string; idleTimeout?: true };

export class NativeActivityIdleTimeout extends Error {
  constructor() {
    super('The original Agent Bot activity timed out waiting for a response.');
  }
}

export function isReadOnlyAgentBotStatusQuestion(text: string): boolean {
  const input = text.trim();
  return /^(?:请\s*)?(?:(?:查|看|问)一下[，,：:\s]*)?(?:(?:现在|目前|当前)\s*)?(?:(?:情况|进展|状态)\s*(?:(?:如何|怎样|怎么样|是什么)(?:了|呢)?|了没)?|到哪(?:一步|里)了|有(?:什么|没有)?进展(?:了)?)[。.!！?？]?$/u.test(input)
    || /^(?:please\s+)?(?:what(?:'s| is)\s+the\s+(?:(?:current|latest)\s+)?status|(?:check|show)\s+the\s+(?:(?:current|latest)\s+)?status|any\s+updates?)[.!?]?$/iu.test(input);
}

interface Waiter {
  inputId: string;
  finish(value: NativeActivityTerminal): void;
}

export function createNativeActivityTurnWaiters() {
  const active = new Map<string, Waiter>();

  return {
    settle(sessionId: string, inputIds: readonly string[] | undefined, terminal: NativeActivityTerminal) {
      const waiter = active.get(sessionId);
      if (!waiter || !inputIds?.includes(waiter.inputId)) return false;
      waiter.finish(terminal);
      return true;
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

export async function publishRetriedNativeActivityReply(ports: {
  assertCurrent(): Promise<void>;
  readReply(): Promise<string>;
  publish(text: string): Promise<{ delegated: boolean }>;
  settle(delegated: boolean): Promise<void>;
}, silent: boolean) {
  await ports.assertCurrent();
  const text = await ports.readReply();
  if (!text && !silent) return;
  const { delegated } = await ports.publish(text);
  await ports.assertCurrent();
  await ports.settle(delegated);
}
