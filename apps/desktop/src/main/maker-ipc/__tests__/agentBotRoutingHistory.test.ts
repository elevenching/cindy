/**
 * Unit tier. The production router must resume the same native conversation
 * and send only its new input and changes. The older isolated runner tests
 * cannot catch a sliding prompt or a restarted router accepting a duplicate.
 * Smallest inputs are A and an unrelated B with an unchanged activity A.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

it('upgrades legacy resumed discriminator checkpoints once without resetting history and forwards non-quantitative summaries', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-upgrade-'));
  const sends: string[] = [];
  const resumes: Array<string | undefined> = [];
  const open = async ({ resume }: { resume?: string }, host: HostToolRun) => {
    resumes.push(resume);
    return {
      id: 'native-discriminator', resumed: Boolean(resume), close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        sends.push((input.parts as { text: string }[])[0]!.text);
        host.emit({ type: 'text', data: '{"kind":"append","activityId":"old-root","moveInputIds":[]}' });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const scope = ['lead', 'bot'];
    const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    const file = path.join(directory, `${key}.json`);
    await writeFile(file, JSON.stringify({
      version: 1,
      resume: 'native-discriminator',
      offered: {},
    }), 'utf8');

    const activities = [{
      id: 'old-root',
      kind: 'project' as const,
      goal: 'Fix retry loop',
      status: 'settled' as const,
      pendingInputs: [],
      conclusion: 'Deployed patch to staging',
      projects: [{ id: 'p-1', title: 'Retry fix', state: 'completed' as const }],
    }];
    const common = {
      directory,
      open,
      scope,
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities,
      quotedActivityId: 'old-root',
    };

    await routeAgentBotInput({ ...common, input: { clientId: 'C1', text: 'Follow up on that fix' } });
    await routeAgentBotInput({ ...common, input: { clientId: 'C2', text: 'Another follow-up' } });

    expect(resumes).toEqual(['native-discriminator', 'native-discriminator']);
    expect(sends[0]).toContain('Updated routing rules (supersede earlier routing instructions):');
    expect(sends[0]).toContain('Priority 1 — Explicit pointer:');
    expect(sends[0]).toContain('NEVER split or open a new activity merely because of turn or round count');
    expect(sends[0]).toContain('"explicitReplyActivity":"old-root"');
    expect(sends[0]).toContain('"status":"settled"');
    expect(sends[0]).toContain('"projects":[{"id":"p-1","title":"Retry fix","state":"completed"}]');
    expect(sends[0]).not.toMatch(/turnCount|roundCount/i);

    expect(JSON.parse(sends[1]!)).toEqual({
      updated: [],
      removed: [],
      ownerMessage: { clientId: 'C2', text: 'Another follow-up' },
      explicitReplyActivity: 'old-root',
    });

    const persisted = JSON.parse(await readFile(file, 'utf8')) as { instructionHash?: string };
    expect(typeof persisted.instructionHash).toBe('string');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


it('offers changed turns once, rebuilding the full index when the model changes or its thread disappears', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-turns-'));
  const resumes: Array<string | undefined> = [];
  const sends: string[] = [];
  let unavailable = false;
  const open = async ({ resume }: { resume?: string }, host: HostToolRun) => {
    resumes.push(resume);
    if (resume && unavailable) throw Object.assign(new Error('History removed'), { code: 'RESUME_UNAVAILABLE' });
    return {
      id: 'native', resumed: Boolean(resume), close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        sends.push((input.parts as { text: string }[])[0]!.text);
        host.emit({ type: 'text', data: '{"kind":"append","activityId":"root"}' });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const turns = [{ rootId: 'root', inputId: 'old', ownerText: 'Prior input' }];
    const options = { directory, open, scope: ['lead'], assertCurrent: async () => {},
      signal: new AbortController().signal,
      activities: [{ id: 'root', kind: 'question' as const, goal: 'Old work', pendingInputs: [] }] };
    const route = (clientId: string, modelIdentity = 'model A', answered = false) =>
      routeAgentBotInput({ ...options, modelIdentity, input: { clientId, text: 'Continue' },
        turns: answered ? [{ ...turns[0]!, answerId: 'r', answerExcerpt: 'A previous answer' }] : turns });
    await route('one');
    await route('two');
    await route('three', 'model A', true);
    await route('four', 'model B', true);
    unavailable = true;
    await route('five', 'model B', true);
    expect(resumes).toEqual([undefined, 'native', 'native', undefined, 'native', undefined]);
    const payloads = sends.map(prompt => JSON.parse(prompt.split('\n').at(-1)!));
    expect(payloads.map(payload => payload.turnUpdates.length)).toEqual([1, 0, 1, 1, 1]);
    expect(payloads[2].turnUpdates[0].answerExcerpt).toBe('A previous answer');
    expect(payloads[4].updated[0].id).toBe('root');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
