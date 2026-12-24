import { expect, it } from 'vitest';
import { supersededGoalReports, agentBotAssignmentCoverage, goalReceiptProjects, agentBotDeliveryReady, authorizeAgentBotActions, explainAgentBotActionRejection, type AgentBotAction } from '../agentBotDecision.js';
import { createAgentBotTurnProposalBuffer } from '../agentBotMainChatTools.js';

const candidates = [{ id: 'A', executionIds: ['one', 'two'] }, { id: 'B', archived: true }];
const requested: AgentBotAction[] = [{ id: 'A', action: 'closeout', mode: 'now' }];
const facts = { candidates, requested, text: '查一下这个任务是否可以收尾了，能收尾就收尾吧' };

it('validates authority and exact source without guessing the meaning of the wording', () => {
  expect(authorizeAgentBotActions(facts)).toMatchObject([{ id: 'A', action: 'closeout' }]);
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
  expect(agentBotDeliveryReady('accepted', [{ ...project, evidence: ' ' }])).toBe(false);
  const independent = { ...project, inputIds: ['verification'], evidence: 'Rechecked the original outcome' };
  expect(agentBotDeliveryReady('accepted', [{ ...project, evidence: undefined }, independent])).toBe(true);
  for (const change of [{ delivery: undefined }, { delivery: { clientId: 'unconfirmed', uncertain: true } }, { conclusion: '' },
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

it('keeps later closeout separate from a present operation, including on stale and ambiguous responses', async () => {
  const makeBuffer = () => createAgentBotTurnProposalBuffer({
    inputId: 'in-1',
    inputText: '收尾并归档',
    activities: [{ id: 'A', goal: '方案', pendingInputs: [], kind: 'question' }],
    appendableGoalIds: new Set(['A']),
    sessionTools: {
      assistant: { name: 'Cindy' },
      sessionId: 'main',
      projects: [],
      tasks: [{ activityId: 'A', sessionId: 'S', title: '方案', phase: 'completed', projectPath: null, queued: 0, url: 'cindy://session/S' }],
    },
  });
  expect(await makeBuffer().invoke('dispatch_task', { goal_id: 'A', task_id: 'S', after_delivery: 'closeout' }))
    .toMatchObject({ ok: true, staged: true });
  expect(await makeBuffer().invoke('dispatch_task', { goal_id: 'A', task_id: 'S', after_delivery: 'closeout_and_archive' }))
    .toMatchObject({ ok: true, staged: true });
  expect(await makeBuffer().invoke('dispatch_task', { goal_id: 'A', task_id: 'S', after_delivery: 'archive_only' }))
    .toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
  expect(await makeBuffer().invoke('dispatch_task', { goal_id: 'A', task_id: 'S', after_delivery: 'cancel' }))
    .toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
  expect(await makeBuffer().invoke('control_goal', { goal_id: 'A', action: 'closeout_only', mode: 'now' }))
    .toMatchObject({ ok: true, staged: true });
  expect(await makeBuffer().invoke('control_goal', { goal_id: 'A', action: 'archive_only', mode: 'now' }))
    .toMatchObject({ ok: true, staged: true });
  expect(await makeBuffer().invoke('control_goal', { goal_id: 'A', action: 'closeout', mode: 'later' }))
    .toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
  expect(await makeBuffer().invoke('control_goal', { goal_id: 'A', action: 'closeout' }))
    .toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
  expect(await makeBuffer().invoke('control_goal', { goal_id: 'A', action: 'cancel', mode: 'later' }))
    .toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
  expect(await makeBuffer().invoke('control_goal', { goal_id: 'A', action: 'closeout', mode: 'now', retain: true }))
    .toMatchObject({ ok: false, error_code: 'INVALID_ARGS' });
});

it('requires complete verbatim assignments', () => {
  expect(agentBotAssignmentCoverage('采购核价，运输改期', [{ activityId: 'A', part: '采购核价' }])).toBe(false);
  expect(agentBotAssignmentCoverage('采购核价，运输改期', [
    { activityId: 'A', part: '采购核价' }, { activityId: 'B', part: '运输改期' },
  ])).toBe(true);
});

it('explains authorization rejections', () => {
  expect(explainAgentBotActionRejection(facts)).toBeUndefined();
  expect(explainAgentBotActionRejection({ ...facts, pinned: 'B' })).toBe('pinned_mismatch');
  expect(explainAgentBotActionRejection({ ...facts, requested: [{ ...requested[0]!, part: '收尾吧' }] })).toBe('part_mismatch');
  expect(explainAgentBotActionRejection({ ...facts, candidates: [] })).toBe('candidate_missing');
  expect(explainAgentBotActionRejection({ ...facts, requested: [{ id: 'A', action: 'closeout', confirmationId: 'c1' }] })).toBe('confirmation_mismatch');
});

it('does not use wording to grant or deny a lifecycle action', () => {
  for (const text of ['按你推荐方案优化并收尾', '先不要收尾', '这个目标收尾了吗？', '先修复，修复交付后再收尾']) {
    expect(authorizeAgentBotActions({
      candidates: [{ id: 'A' }],
      requested: [{ id: 'A', action: 'closeout_only', mode: 'now' }],
      text,
    })).toMatchObject([{ id: 'A', action: 'closeout_only' }]);
  }
});

it('scopes stale exceptions to their original request without accepting a missing or concurrent receipt', () => {
  const current = { inputIds: ['new'], view: { phase: 'completed' }, delivery: { clientId: 'answer', uncertain: false },
    conclusion: 'new result', evidence: 'new checks' };
  const stale = { inputIds: ['old'], view: { phase: 'reviewing' }, directResult: { failed: true } };
  const ordered = ['old', 'new'];
  for (const previous of [stale, { ...stale, view: { phase: 'failed' } },
    { ...current, inputIds: ['old'], delivery: { clientId: 'old', uncertain: true } }]) {
    const inventory = [previous, current];
    const reports = goalReceiptProjects(inventory, 'new', ordered);
    expect(reports).toEqual([current]);
    expect(inventory).toHaveLength(2);
    expect(agentBotDeliveryReady('new', reports)).toBe(true);
    expect(goalReceiptProjects([previous], 'new', ordered)).toEqual([previous]);
  }
  for (const related of [{ ...stale, inputIds: ['new'] }, { ...stale, inputIds: ['unknown'] },
    { ...stale, inputIds: ['old', 'new'] }, { ...stale, held: true }, { ...stale, closeoutContinuation: {} },
    { inputIds: ['old'], view: { phase: 'working' } }]) {
    expect(agentBotDeliveryReady('new', goalReceiptProjects([related, current], 'new', ordered))).toBe(false);
  }
});

it('retires only finished historical errors with independent current evidence and keeps the original record', () => {
  const old = { inputIds: ['first'], view: { phase: 'failed' }, terminalAt: 42,
    delivery: { clientId: 'failure', uncertain: true } };
  const current = { inputIds: ['second'], view: { phase: 'completed' }, terminalAt: 70,
    delivery: { clientId: 'delivered', uncertain: false }, conclusion: 'implemented', evidence: 'tests' };
  const order = ['first', 'second'];
  expect([...supersededGoalReports([old, current], 'second', order)]).toEqual([old]);
  expect(old.view.phase).toBe('failed');
  const endedWithoutReport = { ...old, delivery: undefined };
  expect([...supersededGoalReports([endedWithoutReport, current], 'second', order)]).toEqual([endedWithoutReport]);
  expect(supersededGoalReports([endedWithoutReport, { ...current, evidence: '' }], 'second', order).size).toBe(0);
  for (const blocked of [{ ...old, held: true }, { ...old, closeoutContinuation: {} },
    { ...old, inputIds: order }, { ...old, terminalAt: undefined }, { ...old, view: { phase: 'working' } }]) {
    expect(supersededGoalReports([blocked, current], 'second', order).size).toBe(0);
  }
  expect(supersededGoalReports([old, { ...current, evidence: '' }], 'second', order).size).toBe(0);
  expect(supersededGoalReports([old, current, { ...old, inputIds: ['second'] }], 'second', order).size).toBe(0);
});
