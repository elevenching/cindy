/**
 * Regression for the local private-chat execution service. Existing coordinator
 * tests only start one native turn per session. Smallest failing case is a
 * never-settled A followed by B, B's explicit supplement, and a duplicate B.
 * Unit tier, fake engine transport, real execution admission and settlement.
 */
import { expect, it, vi } from 'vitest';
import { createBuddyParallelExecution, type ParallelExecutionPorts } from '../buddyParallelExecution.js';
import type { HostToolRun } from '../../local-agent/server.js';

it('uses independent runtimes, owns tool calls by input and preserves a quoted execution', async () => {
  const service = createBuddyParallelExecution();
  const runtime = new Map<string, HostToolRun>();
  const admissions = new Map<string, string>();
  const sends: string[] = [];
  const writes: Array<{ id: string; root: string; text: string }> = [];
  const invoke = vi.fn(async (message: { clientId: string }) => ({ accepted: message.clientId }));
  const ports: ParallelExecutionPorts = {
    sessionId: 'private-chat',
    assertCurrent: async () => {},
    async prepare(input, canAppend) {
      const prior = admissions.get(input.clientId);
      if (prior) return { rootId: prior, duplicate: true };
      const rootId = input.replyToClientId ? admissions.get(input.replyToClientId)! : input.clientId;
      expect(canAppend(rootId)).toBe(true);
      admissions.set(input.clientId, rootId);
      return { rootId, duplicate: false };
    },
    context: async () => '',
    markRunning: async () => {},
    async open(rootId, host) {
      runtime.set(rootId, host);
      return {
        id: rootId, resumed: false, close: async () => {},
        async call(_, params) {
          sends.push((params.parts as [{ text: string }])[0].text);
        },
      };
    },
    async publish(input, root, outcome, text) {
      if (outcome === 'completed') writes.push({ id: input.clientId, root, text });
    },
    invoke,
    warn: vi.fn(),
  };
  const end = (id: string, text: string) => {
    runtime.get(id)!.emit({ type: 'text', data: text });
    runtime.get(id)!.emit({ type: 'turn_end', data: { status: 'completed' } });
  };
  try {
    await service.submit({ clientId: 'A', text: 'held' }, ports);
    await service.submit({ clientId: 'B', text: 'other' }, ports);
    await service.submit({ clientId: 'B', text: 'other' }, ports);
    await service.submit({ clientId: 'C', text: 'addition', replyToClientId: 'B' }, ports);
    await vi.waitFor(() => expect(sends).toEqual(['held', 'other']), { interval: 5 });
    expect(await runtime.get('B')!.invoke('dispatch_project', {})).toEqual({ accepted: 'B' });
    expect(invoke).toHaveBeenCalledTimes(1);
    end('B', 'B first');
    await vi.waitFor(() => expect(sends).toEqual(['held', 'other', 'addition']), { interval: 5 });
    end('B', 'C stays on B');
    end('A', 'A last');
    await vi.waitFor(() => expect(writes).toEqual([
      { id: 'B', root: 'B', text: 'B first' },
      { id: 'C', root: 'B', text: 'C stays on B' },
      { id: 'A', root: 'A', text: 'A last' },
    ]), { interval: 5 });
    expect(runtime.size).toBe(2);
    await expect(runtime.get('B')!.invoke('dispatch_project', {})).rejects.toThrow('No current owner request');
  } finally {
    service.abortAll();
  }
});
