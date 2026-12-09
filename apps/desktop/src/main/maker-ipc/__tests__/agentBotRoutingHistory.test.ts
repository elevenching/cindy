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

it('retries an omitted group mode, preserves the decision on replay, and never starts a group from a receipt', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-group-'));
  const sends: string[] = [];
  const targets = ['Cost', 'Access', 'Safety'].map(speakerLabel => ({
    new: { kind: 'question', goal: 'Discuss ' + speakerLabel }, part: speakerLabel, speakerLabel,
  }));
  const open = async (_route: { resume?: string }, host: HostToolRun) => ({
    id: 'group-discriminator', resumed: Boolean(_route.resume), close: async () => {},
    async call(_method: string, input: Record<string, unknown>) {
      sends.push((input.parts as { text: string }[])[0]!.text);
      const result = sends.length === 1 ? targets : targets.map(target => ({ ...target, collaborationMode: 'round_robin' }));
      host.emit({ type: 'text', data: JSON.stringify({ targets: result }) });
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  });
  try {
    const options = { directory, open, scope: ['lead', 'discussion-bot'], signal: new AbortController().signal,
      assertCurrent: async () => {}, activities: [], input: { clientId: 'cohort', text: 'Have three people discuss and summarize.' } };
    const parsed = await routeAgentBotInput(options);
    expect(parsed).toMatchObject({ targets: targets.map(target => ({ ...target, collaborationMode: 'round_robin' })) });
    expect(await routeAgentBotInput(options)).toEqual(parsed);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toContain('"collaborationMode":"round_robin","targets"');
    expect(sends[1]).toContain('chooses a participant to summarize');
    const fromReceipt = await routeAgentBotInput({ ...options, input: { clientId: 'receipt', text: 'A result' },
      receipt: { ownerInputId: 'cohort', rootId: 'source', messageId: 'publication', depth: 1 } });
    expect(fromReceipt).toEqual({ targets: [], moveInputIds: [] });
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

it('retries once on a clean session when malformed output puts an object in activityId and never persists bad output', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-recover-'));
  const calls: Array<{ resume?: string; text: string }> = [];
  let seq = 0;
  const open = async ({ resume }: { resume?: string }, host: HostToolRun) => {
    seq += 1;
    const id = `discriminator-${seq}`;
    return {
      id,
      resumed: Boolean(resume),
      close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        const text = (input.parts as { text: string }[])[0]!.text;
        calls.push({ resume, text });
        const payload = resume
          ? '{"targets":[{"activityId":{"kind":"question","goal":"Check tasks"}}]}'
          : calls.length === 1
            ? '{"targets":[{"new":{"kind":"question","goal":"Initial task"}}]}'
            : '{"targets":[{"new":{"kind":"question","goal":"Check tasks"}}]}';
        host.emit({ type: 'text', data: payload });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const scope = ['lead', 'bot'];
    const common = {
      directory, open, scope, signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [{ id: 'existing', kind: 'question' as const, goal: 'Earlier work', pendingInputs: [] }],
    };
    await routeAgentBotInput({ ...common, input: { clientId: 'in-1', text: 'First question' } });
    const recovered = await routeAgentBotInput({ ...common, input: { clientId: 'in-2', text: 'Check tasks' } });

    expect(calls.map(c => c.resume)).toEqual([undefined, 'discriminator-1', undefined]);
    expect(calls[2]!.text).toContain('"new":{"kind":"question","goal":"short goal"}');
    expect(recovered).toMatchObject({ targets: [{ new: { kind: 'question', goal: 'Check tasks' } }] });

    const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    const saved = JSON.parse(await readFile(path.join(directory, `${key}.json`), 'utf8')) as {
      resume?: string;
      settled?: { inputId: string; output: string };
    };
    expect(saved.resume).toBe('discriminator-3');
    expect(saved.settled?.inputId).toBe('in-2');
    expect(JSON.parse(saved.settled!.output)).toMatchObject({ targets: [{ new: { kind: 'question', goal: 'Check tasks' } }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('discards corrupt settled output and resets poisoned state after repeated invalid outputs', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-corrupt-'));
  const scope = ['lead', 'bot'];
  const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  const file = path.join(directory, `${key}.json`);
  const resumes: Array<string | undefined> = [];
  let mode: 'fail' | 'succeed' = 'succeed';
  const open = async ({ resume }: { resume?: string }, host: HostToolRun) => {
    resumes.push(resume);
    return {
      id: `session-${resumes.length}`,
      resumed: Boolean(resume),
      close: async () => {},
      async call() {
        host.emit({
          type: 'text',
          data: mode === 'fail'
            ? '{"targets":[{"activityId":{"kind":"question","goal":"Broken"}}]}'
            : '{"targets":[{"new":{"kind":"question","goal":"Recovered"}}]}',
        });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    await writeFile(file, JSON.stringify({
      version: 1,
      resume: 'poisoned-session',
      offered: { existing: 'hash' },
      settled: { inputId: 'bad-1', output: '{"targets":[{"activityId":{"kind":"question","goal":"Broken"}}]}' },
    }), 'utf8');

    const result = await routeAgentBotInput({
      directory, open, scope, signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [], input: { clientId: 'bad-1', text: 'Retry after corrupt settled' },
    });
    expect(resumes).toEqual([undefined]);
    expect(result).toMatchObject({ targets: [{ new: { kind: 'question', goal: 'Recovered' } }] });

    mode = 'fail';
    await expect(routeAgentBotInput({
      directory, open, scope, signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [], input: { clientId: 'bad-2', text: 'Persistently invalid' },
    })).rejects.toThrow();

    const cleaned = JSON.parse(await readFile(file, 'utf8')) as {
      resume?: string;
      pending?: string;
      settled?: unknown;
      offered: Record<string, string>;
    };
    expect(cleaned.resume).toBeUndefined();
    expect(cleaned.pending).toBeUndefined();
    expect(cleaned.settled).toBeUndefined();
    expect(cleaned.offered).toEqual({});

    mode = 'succeed';
    const next = await routeAgentBotInput({
      directory, open, scope, signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [], input: { clientId: 'ok-3', text: 'Next clean question' },
    });
    expect(resumes.at(-1)).toBeUndefined();
    expect(next).toMatchObject({ targets: [{ new: { kind: 'question', goal: 'Recovered' } }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('forwards archived quoted turns as read-only background while rejecting append to the archived activity', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-archived-quote-'));
  const sends: string[] = [];
  let reply = '{"targets":[{"new":{"kind":"question","goal":"Follow-up work"},"context":{"activities":["archived-root"],"inputs":[]}}]}';
  const open = async ({ resume }: { resume?: string }, host: HostToolRun) => ({
    id: 'disc-archived',
    resumed: Boolean(resume),
    close: async () => {},
    async call(_method: string, input: Record<string, unknown>) {
      sends.push((input.parts as { text: string }[])[0]!.text);
      host.emit({ type: 'text', data: reply });
      host.emit({ type: 'turn_end', data: { status: 'completed' } });
    },
  });
  try {
    const turns = [{ rootId: 'archived-root', inputId: 'old-1', ownerText: 'Old question', answerId: 'ans-1', answerExcerpt: 'Old answer' }];
    const routed = await routeAgentBotInput({
      directory, open, scope: ['lead'], signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [],
      turns,
      quotedArchivedActivityId: 'archived-root',
      quotedInputIds: ['old-1'],
      input: { clientId: 'new-1', text: 'Use that old result', replyToClientId: 'ans-1' },
    });
    const payload = JSON.parse(sends[0]!.split('\n').at(-1)!) as {
      explicitReplyActivity?: string;
      ownerMessage: { quotedActivityId?: string; quotedActivityArchived?: boolean; quotedInputIds?: string[] };
      turnUpdates: Array<{ rootId: string; inputId: string }>;
    };
    expect(payload.explicitReplyActivity).toBeUndefined();
    expect(payload.ownerMessage).toMatchObject({
      quotedActivityId: 'archived-root',
      quotedActivityArchived: true,
      quotedInputIds: ['old-1'],
    });
    expect(payload.turnUpdates).toEqual([expect.objectContaining({ rootId: 'archived-root', inputId: 'old-1' })]);
    expect(routed).toMatchObject({
      targets: [{
        new: { kind: 'question', goal: 'Follow-up work' },
        context: { activities: ['archived-root'], turns: [{ rootId: 'archived-root', inputId: 'old-1', answerId: 'ans-1' }] },
      }],
    });

    reply = '{"targets":[{"activityId":"archived-root","context":{"activities":[],"inputs":[]}}]}';
    await expect(routeAgentBotInput({
      directory, open, scope: ['lead'], signal: new AbortController().signal, assertCurrent: async () => {},
      activities: [], turns, quotedArchivedActivityId: 'archived-root',
      input: { clientId: 'new-2', text: 'Try appending to archived', replyToClientId: 'ans-1' },
    })).rejects.toThrow(/available activity/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('isolates closing activities and status inquiries into new read-only question activities and rejects appends', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bot-routing-closing-'));
  const sends: string[] = [];
  const resumes: Array<string | undefined> = [];
  let reply = '{"targets":[{"new":{"kind":"question","goal":"Check closeout progress"},"context":{"activities":["closing-root"],"inputs":[]}}],"moveInputIds":[]}';
  const open = async ({ resume }: { resume?: string }, host: HostToolRun) => {
    resumes.push(resume);
    return {
      id: `disc-closing-${resumes.length}`,
      resumed: Boolean(resume),
      close: async () => {},
      async call(_method: string, input: Record<string, unknown>) {
        sends.push((input.parts as { text: string }[])[0]!.text);
        host.emit({ type: 'text', data: reply });
        host.emit({ type: 'turn_end', data: { status: 'completed' } });
      },
    };
  };
  try {
    const closingActivities = [{
      id: 'closing-root',
      kind: 'project' as const,
      goal: 'Verify deployment',
      status: 'in_progress' as const,
      pendingInputs: [],
      closeoutInProgress: true,
      closeoutPhase: 'working' as const,
    }];
    const routed = await routeAgentBotInput({
      directory,
      open,
      scope: ['lead'],
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      closingActivities,
      quotedClosingActivityId: 'closing-root',
      input: { clientId: 'inq-1', text: '查一下，这个收尾到底在收什么？', replyToClientId: 'msg-1' },
    });
    expect(sends[0]).toContain('Status/progress queries vs. work instructions:');
    expect(sends[0]).toContain('Closing activities in closingActivities (closeoutInProgress: true) are removed from candidates');
    const payload = JSON.parse(sends[0]!.split('\n').at(-1)!) as {
      closingActivities?: typeof closingActivities;
      explicitReplyActivity?: string;
      ownerMessage: { quotedActivityId?: string; quotedActivityClosing?: boolean };
    };
    expect(payload.closingActivities).toEqual(closingActivities);
    expect(payload.explicitReplyActivity).toBeUndefined();
    expect(payload.ownerMessage).toMatchObject({
      quotedActivityId: 'closing-root',
      quotedActivityClosing: true,
    });
    expect(routed).toMatchObject({
      targets: [{
        new: { kind: 'question', goal: 'Check closeout progress' },
        context: { activities: ['closing-root'], turns: [] },
      }],
    });

    reply = '{"targets":[{"activityId":"closing-root","context":{"activities":[],"inputs":[]}}]}';
    await expect(routeAgentBotInput({
      directory,
      open,
      scope: ['lead'],
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      activities: [],
      closingActivities,
      quotedClosingActivityId: 'closing-root',
      input: { clientId: 'inq-2', text: '再试一次追加', replyToClientId: 'msg-1' },
    })).rejects.toThrow(/available activity/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
