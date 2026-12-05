/**
 * Unit tier. The production router must resume the same native conversation
 * and send only its new input and changes. The older isolated runner tests
 * cannot catch a sliding prompt or a restarted router accepting a duplicate.
 * Smallest inputs are A and an unrelated B with an unchanged activity A.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { routeAgentBotInput } from '../agentBotRoutingHistory.js';
import { createNativeActivityTurnWaiters } from '../agentBotNativeTurn.js';
import type { HostToolRun } from '../../local-agent/server.js';

it('resumes one discriminator and appends only a new input and changed activity data', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-'));
  const sends: string[] = [];
  const resumes: Array<string | undefined> = [];
  const open = async ({ resume }: { resume?: string }, host: HostToolRun) => {
    resumes.push(resume);
    return {
      id: 'native-discriminator', resumed: Boolean(resume), close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        sends.push((input.parts as { text: string }[])[0]!.text);
        host.emit({ type: 'text', data: '{"kind":"question","goal":"Independent request"}' });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const first = { directory, open, scope: ['lead', 'bot'], signal: new AbortController().signal,
      assertCurrent: async () => {}, activities: [{ id: 'existing', kind: 'question' as const, goal: 'Previously tracked', pendingInputs: [] }] };
    await routeAgentBotInput({ ...first, input: { clientId: 'A', text: 'first input' } });
    await routeAgentBotInput({ ...first, input: { clientId: 'B', text: 'new input' } });
    await routeAgentBotInput({ ...first, input: { clientId: 'B', text: 'new input' } });
    expect(resumes).toEqual([undefined, 'native-discriminator']);
    expect(sends[0]).toContain('first input');
    expect(sends[0]).toContain('Previously tracked');
    expect(JSON.parse(sends[1]!)).toEqual({
      updated: [], removed: [], ownerMessage: { clientId: 'B', text: 'new input' },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('completes the native wait only for the accepted activity and input', async () => {
  const turns = createNativeActivityTurnWaiters();
  const signal = new AbortController().signal;
  const waiting = turns.wait('lane-A', 'input-2', signal, async () => {
    turns.settle('lane-B', ['input-2'], { outcome: 'failed' });
    turns.settle('lane-A', ['input-1'], { outcome: 'failed' });
    turns.settle('lane-A', ['input-2'], { outcome: 'completed', outputId: 'final-answer' });
  });
  await expect(waiting).resolves.toEqual({ outcome: 'completed', outputId: 'final-answer' });
});
