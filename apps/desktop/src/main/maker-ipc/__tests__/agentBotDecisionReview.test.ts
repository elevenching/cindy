import { describe, expect, it, vi } from 'vitest';
import {
  agentBotAssignmentCoverage, reviewAgentBotActions, reviewAgentBotDisposition,
  type AgentBotActionReview,
} from '../agentBotDecisionReview.js';

const signal = new AbortController().signal;
const facts: AgentBotActionReview = {
  text: '查一下这个任务是否可以收尾了，能收尾就收尾吧',
  pinned: 'A',
  requested: [{ id: 'A', action: 'closeout' }],
  candidates: [{ id: 'A', title: '采购', executions: [{ id: 'one', title: '供应商报价' }] }, { id: 'B', title: '运输' }],
};
const safe = { id: 'A', action: 'closeout', mode: 'if_ready' };
const assess = (...operations: unknown[]) => vi.fn(async (_request: string) => JSON.stringify({ scope: 'each', operations }));

describe('authorization from full owner wording', () => {
  it('uses complete source facts and independent targets without priming the review with the proposed operation', async () => {
    const check = assess(safe);
    expect(await reviewAgentBotActions(facts, check, signal)).toEqual([{ id: 'A', action: 'closeout',
      ifReady: true, retain: false, scope: 'each' }]);
    const sent = JSON.parse(check.mock.calls[0]![0].split('\n').at(-1)!);
    expect(sent).toMatchObject({ text: facts.text, pinned: 'A', candidates: facts.candidates });
    expect(sent).not.toHaveProperty('requested');
  });

  it.each(['不要取消采购活动', '解释一下“取消采购活动”是什么意思', '等我确认之后再取消采购活动'])(
    'rejects a truncated request without authorizing the action %s', async text => {
      const check = assess({ ...safe, mode: 'now', action: 'cancel' });
      expect(await reviewAgentBotActions({ ...facts, text,
        requested: [{ id: 'A', action: 'cancel', part: '取消采购活动' }] }, check, signal)).toEqual([]);
      expect(check).not.toHaveBeenCalled();
    });

  it.each([[], [{ ...safe, id: 'B' }], [{ ...safe, action: 'cancel' }], [{ ...safe, mode: 'wait' }],
    [{ ...safe, mode: 'inspect' }], [{ ...safe, retain: true }], [{ ...safe, confirmation: true }],
    [safe, safe], [{ ...safe, executionId: 'one' }]].map(ops => ({ ops })))('denies an inexact review %#', async ({ ops }) => {
    expect(await reviewAgentBotActions(facts, assess(...ops), signal)).toEqual([]);
  });

  it('only accepts confirmation for the same current action and consequence', async () => {
    const confirmation = { id: 'A', action: 'closeout' as const, retain: true, question: '保留列出的工作树并收尾？' };
    const check = assess({ ...safe, retain: true, confirmation: true });
    const input = { ...facts, text: '就这么办', confirmation };
    expect(await reviewAgentBotActions(input, check, signal)).toMatchObject([{ retain: true, requiresConfirmation: true }]);
    expect(await reviewAgentBotActions({ ...input, confirmation: { ...confirmation, id: 'B' } }, check, signal)).toEqual([]);
    expect(await reviewAgentBotActions({ ...input, confirmation: { ...confirmation, retain: false } }, check, signal)).toEqual([]);
  });

  it('rechecks execution identity and never infers cancellation from a sole remaining session', async () => {
    const requested = [{ id: 'A', action: 'cancel_execution' as const, executionId: 'one' }];
    const input = { ...facts, text: '取消运输执行会话', requested };
    expect(await reviewAgentBotActions(input, assess(), signal)).toEqual([]);
    expect(await reviewAgentBotActions(input, assess({ ...requested[0], executionId: 'foreign', mode: 'now' }), signal)).toEqual([]);
    expect(await reviewAgentBotActions({ ...input, text: '停止供应商报价的执行' },
      assess({ ...requested[0], mode: 'now' }), signal)).toMatchObject(requested);
  });

  it('reports only the reason for lost authority and distinguishes an unrelated prohibition from the selected operation', async () => {
    const input = { ...facts, text: '恢复采购活动，不要重做', requested: [{ id: 'A', action: 'restore' as const }],
      candidates: [{ id: 'A', title: '采购', archived: true, archivedAt: 6 }] };
    const denied = vi.fn();
    expect(await reviewAgentBotActions(input, assess(), signal, denied)).toEqual([]);
    expect(await reviewAgentBotActions(input, assess({ id: 'A', action: 'restore', mode: 'if_ready' }), signal, denied)).toEqual([]);
    expect(await reviewAgentBotActions(input, assess({ id: 'B', action: 'restore', mode: 'now' }), signal, denied)).toEqual([]);
    expect(denied.mock.calls).toEqual([['unconfirmed'], ['mode'], ['identity']]);
    expect(await reviewAgentBotActions(input, assess({ id: 'A', action: 'restore', mode: 'now' }), signal, denied))
      .toMatchObject([{ id: 'A', action: 'restore', retain: false }]);
    expect(denied).toHaveBeenCalledTimes(3);
  });

  it('prevents stale, reassigned or cross-state operations', async () => {
    const check = assess(safe);
    expect(await reviewAgentBotActions({ ...facts, pinned: 'B' }, check, signal)).toEqual([]);
    expect(await reviewAgentBotActions({ ...facts, candidates: [{ id: 'A', title: 'A', archived: true }] }, check, signal)).toEqual([]);
    const restore = { id: 'A', action: 'restore' as const };
    const input = { ...facts, text: '恢复采购活动', pinned: undefined, requested: [restore] };
    expect(await reviewAgentBotActions(input, assess({ ...restore, mode: 'now' }), signal)).toEqual([]);
    expect(await reviewAgentBotActions({ ...input, candidates: [{ id: 'A', title: '采购', archived: true }] },
      assess({ ...restore, mode: 'now' }), signal)).toMatchObject([restore]);
    const aborted = AbortSignal.abort();
    await expect(reviewAgentBotActions(facts, check, aborted)).rejects.toThrow();
  });
});

it('rejects unverifiable claims or incomplete assignments without classifying the wording itself', async () => {
  const reply = '我已完成归档';
  const review = vi.fn(async () => '{"covered":true,"bounded":true,"truthful":false}');
  expect(await reviewAgentBotDisposition('可以归档吗', { reply, targets: [], moveInputIds: [] }, review, signal)).toBe('truth');
  expect(agentBotAssignmentCoverage('采购核价，运输改期', [{ activityId: 'A', part: '采购核价' }])).toBe(false);
  expect(agentBotAssignmentCoverage('采购核价，运输改期', [
    { activityId: 'A', part: '采购核价' }, { activityId: 'B', part: '运输改期' },
  ])).toBe(true);
});

it('retries a stalled independent authorization once within its original deadline, never a refusal', async () => {
  const first = new AbortController();
  const time = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(first.signal);
  try {
    const check = vi.fn(async (_text: string, _signal: AbortSignal) => JSON.stringify({ scope: 'each', operations: [safe] }))
      .mockImplementationOnce(async () => new Promise<string>(() => {}));
    const result = reviewAgentBotActions(facts, check, signal);
    first.abort();
    expect(await result).toMatchObject([{ id: 'A', ifReady: true }]);
    expect(check).toHaveBeenCalledTimes(2);
    expect(check.mock.calls[0]?.[0]).toEqual(check.mock.calls[1]?.[0]);
    expect(check.mock.calls[0]?.[1].aborted).toBe(true);
    expect(check.mock.calls[1]?.[1].aborted).toBe(false);
    const denied = assess();
    expect(await reviewAgentBotActions(facts, denied, signal)).toEqual([]);
    expect(denied).toHaveBeenCalledTimes(1);
  } finally {
    time.mockRestore();
  }
});

it('stops an outstanding authorization without retrying after caller cancellation', async () => {
  const controller = new AbortController();
  const check = vi.fn(async () => new Promise<string>(() => {}));
  const result = reviewAgentBotActions(facts, check, controller.signal);
  controller.abort();
  await expect(result).rejects.toThrow();
  expect(check).toHaveBeenCalledTimes(1);
});

it('can recover a stalled read-only assignment check without requesting a new classification', async () => {
  const deadline = new AbortController();
  const time = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  try {
    const review = vi.fn(async () => '{"covered":true,"bounded":true,"truthful":true}')
      .mockImplementationOnce(async () => new Promise<string>(() => {}));
    const verdict = reviewAgentBotDisposition('一共多少', { targets: [], reply: '三件', moveInputIds: [] }, review, signal);
    deadline.abort();
    expect(await verdict).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(2);
  } finally {
    time.mockRestore();
  }
});
