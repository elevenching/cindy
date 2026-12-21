import { expect, it } from 'vitest';
import { agentBotAssignmentCoverage, agentBotDeliveryReady, authorizeAgentBotActions, explainAgentBotActionRejection, isJsonObjectOutput, type AgentBotAction } from '../agentBotDecision.js';
import { readAgentBotRoute } from '../agentBotDuplex.js';

const candidates = [{ id: 'A', executionIds: ['one', 'two'] }, { id: 'B', archived: true }];
const requested: AgentBotAction[] = [{ id: 'A', action: 'closeout', mode: 'if_ready' }];
const facts = { candidates, requested, text: '查一下这个任务是否可以收尾了，能收尾就收尾吧' };

it('validates authority and exact source without guessing the meaning of the wording', () => {
  expect(authorizeAgentBotActions(facts)).toMatchObject([{ id: 'A', action: 'closeout', ifReady: true }]);
  expect(authorizeAgentBotActions({ ...facts, text: '继续'.repeat(25_000) + facts.text, requested: [] })).toEqual([]);
  expect(authorizeAgentBotActions({ ...facts, text: ' '.repeat(20) })).toEqual([]);
  expect(authorizeAgentBotActions({ ...facts, requested: [...requested, ...requested] })).toEqual([]);
  expect(authorizeAgentBotActions({ ...facts, pinned: 'B' })).toEqual([]);
  expect(authorizeAgentBotActions({ ...facts, requested: [{ ...requested[0]!, part: '收尾吧' }] })).toEqual([]);
  expect(authorizeAgentBotActions({ ...facts, mixed: true, requested: [{ ...requested[0]!, conditions: ['先推送'] }] })).toEqual([]);
  expect(authorizeAgentBotActions({ ...facts, candidates: [] })).toEqual([]);
  expect(authorizeAgentBotActions({ ...facts, requested: [{ id: 'A', action: 'restore' }] })).toEqual([]);
  expect(authorizeAgentBotActions({ ...facts, requested: [{ id: 'B', action: 'restore' }] })).toMatchObject([{ action: 'restore' }]);
  expect(authorizeAgentBotActions({ ...facts, requested: [{ id: 'B', action: 'cancel' }] })).toEqual([]);
});

it('treats lifecycle operations on an archived target as an idempotent result', () => {
  const result = authorizeAgentBotActions({
    text: '把当前目标收尾，之前的目标也收尾',
    candidates: [{ id: 'current' }, { id: 'archived', archived: true }],
    requested: [
      { id: 'current', action: 'closeout', mode: 'now' },
      { id: 'archived', action: 'closeout', mode: 'now' },
    ],
  });
  expect(result).toMatchObject([
    { id: 'current', action: 'closeout' },
    { id: 'archived', action: 'closeout', alreadyArchived: true },
  ]);
});

it('requires a current matching confirmation and explicit retention', () => {
  const confirmation = { id: 'A', action: 'closeout' as const, publicationId: 'question', retain: true };
  const input = { ...facts, text: '就这么办', requested: [{ ...requested[0]!, confirmationId: 'question', retain: true as const }] };
  expect(authorizeAgentBotActions(input)).toEqual([]);
  expect(authorizeAgentBotActions({ ...input, confirmation })).toMatchObject([{ requiresConfirmation: true, retain: true }]);
  for (const change of [{ id: 'B' }, { action: 'cancel' as const }, { publicationId: 'expired' }, { retain: false }]) {
    expect(authorizeAgentBotActions({ ...input, confirmation: { ...confirmation, ...change } })).toEqual([]);
  }
});

it('requires the current execution and every related publication before cleanup', () => {
  const project = { inputIds: ['accepted'], delivery: { clientId: 'result' }, view: { phase: 'completed' },
    evidence: 'fixed height and two options verified', conclusion: 'delivered' };
  expect(agentBotDeliveryReady('accepted', [project])).toBe(true);
  expect(agentBotDeliveryReady('accepted', [])).toBe(false);
  expect(agentBotDeliveryReady('next', [project])).toBe(false);
  for (const change of [{ delivery: undefined }, { evidence: '' }, { conclusion: '' },
    { view: { phase: 'failed' } }, { view: { phase: 'reviewing' } }]) {
    expect(agentBotDeliveryReady('accepted', [project, { ...project, ...change }])).toBe(false);
  }
});

it('allows an execution operation only for one selected execution of this activity', () => {
  const stop = (executionId?: string) => authorizeAgentBotActions({ ...facts, text: '停止指定执行',
    requested: [{ id: 'A', action: 'cancel_execution', executionId }] });
  expect(stop()).toEqual([]);
  expect(stop('foreign')).toEqual([]);
  expect(stop('two')).toMatchObject([{ action: 'cancel_execution', executionId: 'two' }]);
  expect(authorizeAgentBotActions({ ...facts, requested: [{ id: 'A', action: 'cancel', executionId: 'two' }] })).toEqual([]);
});

it('keeps later closeout separate from a present operation, including on stale and ambiguous responses', () => {
  const read = (target: object) => readAgentBotRoute(JSON.stringify({ targets: [{ activityId: 'A', ...target }] }),
    [{ id: 'A', goal: '方案', pendingInputs: [], kind: 'question' }]);
  expect(read({ afterDelivery: 'closeout' })).toMatchObject({ targets: [{ activityId: 'A', afterDelivery: 'closeout' }] });
  expect(read({ intent: 'closeout', mode: 'if_ready' })).toMatchObject({ targets: [{ activityId: 'A', intent: 'closeout', mode: 'if_ready' }] });
  expect(read({ intent: 'closeout', mode: 'now', afterDelivery: 'archive_only' }))
    .toMatchObject({ targets: [{ activityId: 'A', intent: 'closeout', mode: 'now' }] });
  expect(read({ intent: 'closeout_only', mode: 'now' })).toMatchObject({ targets: [{ intent: 'closeout_only' }] });
  expect(read({ intent: 'archive_only', mode: 'now' })).toMatchObject({ targets: [{ intent: 'archive_only' }] });
  expect(read({ afterDelivery: 'closeout_and_archive' })).toMatchObject({ targets: [{ afterDelivery: 'closeout_and_archive' }] });
  expect(() => read({ intent: 'archive_only', mode: 'now', afterDelivery: 'closeout' })).toThrow();
  expect(() => read({ afterDelivery: 'archive_only' })).toThrow();
  for (const target of [{ intent: 'closeout' }, { intent: 'cancel', mode: 'if_ready' }, { afterDelivery: 'cancel' },
    { retain: true }, { mode: 'now' }]) {
    expect(() => read(target)).toThrow();
  }
  try {
    read({ intent: 'closeout' });
    expect.unreachable();
  } catch (error) {
    expect(error).toMatchObject({ reason: 'format' });
  }
});

it('requires complete verbatim assignments', () => {
  expect(agentBotAssignmentCoverage('采购核价，运输改期', [{ activityId: 'A', part: '采购核价' }])).toBe(false);
  expect(agentBotAssignmentCoverage('采购核价，运输改期', [
    { activityId: 'A', part: '采购核价' }, { activityId: 'B', part: '运输改期' },
  ])).toBe(true);
});

it('explains authorization rejections and detects plain or fenced JSON objects', () => {
  expect(explainAgentBotActionRejection(facts)).toBeUndefined();
  expect(explainAgentBotActionRejection({ ...facts, pinned: 'B' })).toBe('pinned_mismatch');
  expect(explainAgentBotActionRejection({ ...facts, requested: [{ ...requested[0]!, part: '收尾吧' }] })).toBe('part_mismatch');
  expect(explainAgentBotActionRejection({ ...facts, candidates: [] })).toBe('candidate_missing');
  expect(explainAgentBotActionRejection({ ...facts, requested: [{ id: 'A', action: 'closeout', confirmationId: 'c1' }] })).toBe('confirmation_mismatch');
  expect(isJsonObjectOutput('{"targets":[]}')).toBe(true);
  expect(isJsonObjectOutput('```json\n{"targets":[]}\n```')).toBe(true);
  expect(isJsonObjectOutput('这项操作的对象或授权条件还没核实，已暂停。')).toBe(false);
});
