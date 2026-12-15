import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { assignmentEvidence, resolveAssignment } from '../agentBotAssignment.js';
import { agentBotCloseoutRequest, buildAgentBotActivityCloseoutEnvelope, agentBotExecutionRequest, buildAgentBotActivityTurnEnvelope } from '../agentBotActivityPolicy.js';
import { routeAgentBotInput } from '../agentBotRoutingHistory.js';

const issues = ['重复提醒', '主聊跳到底部后回跳', '任务和活动标签乱跳'];
const activities = issues.map((topic, index) => ({ id: String(index), kind: 'project' as const, goal: '排查' + topic, pendingInputs: [] }));
const status = '还没找到问题吗？这三个情况';
const first = '我已经重启了。\n第一个已经修复了是吧？';
const mixed = first + '第二个第三个都清楚了吗？可以修复了吗？';
const deliver = '把另外两个问题修复了，然后直接交付收尾';
const targets = issues.map((topic, index) => ({ activityId: String(index), topic }));

async function replay(text: string, output: object) {
  const directory = await mkdtemp(path.join(tmpdir(), 'assignment-'));
  try {
    const route = await routeAgentBotInput({
      directory, activities, scope: ['test'], signal: new AbortController().signal,
      input: { clientId: 'owner', text }, assertCurrent: async () => {},
      open: async ({ resume, instructions }, host) => ({
        id: 'test', resumed: Boolean(resume), close: async () => {},
        async call(_method, params) {
          expect(instructions).toContain('Never use tools');
          const input = JSON.parse((params.parts as { text: string }[])[0]!.text);
          if (!input.repair) expect(input.ownerMessage.text).toBe(text);
          host.emit({ type: 'text', data: JSON.stringify(output) });
          host.emit({ type: 'turn_end', data: { status: 'completed' } });
        },
      }),
    });
    if (!('targets' in route)) throw new Error('Expected targets');
    return route;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

it('routes fresh checks separately, answers known issues once and retains the exact authority for delivery', async () => {
  const check = await replay(status, { targets });
  expect(check.targets.map(target => target.assignment?.text)).toEqual(issues.map(topic => '「' + topic + '」，还没找到问题吗？'));
  const reply = '第二和第三项已复现，可以修复。';
  const result = await replay(mixed, { reply, targets: [{ ...targets[0], part: first }] });
  expect(result.reply).toBe(reply);
  expect(result.targets).toMatchObject([{ activityId: '0', part: first, assignment: {
    original: first, text: '我已经重启了。\n「重复提醒」已经修复了是吧？',
  } }]);
  const work = await replay(deliver, { targets: targets.slice(1).map(target => ({ ...target, afterDelivery: 'closeout' })) });
  expect(work.targets).toHaveLength(2);
  for (const [i, target] of work.targets.entries()) {
    const text = '把「' + issues[i + 1] + '」修复了，然后直接交付收尾';
    expect(target).toMatchObject({ activityId: String(i + 1), afterDelivery: 'closeout', assignment: { text, original: deliver } });
    expect(target.part).toBeUndefined();
    const envelope = buildAgentBotActivityTurnEnvelope({ ownerText: deliver, part: target.assignment?.text,
      projects: [], explicitPointer: null, isInitialTurn: false });
    expect(envelope.endsWith(text)).toBe(true);
    const execution = agentBotExecutionRequest([{ id: 'owner', text: deliver, target, constraints: [] }], '另加串行保存设计，直接归档');
    expect(execution).toMatchObject({ authoredText: deliver, message: text });
    expect(execution.context).not.toContain('串行保存');
    const closeout = agentBotCloseoutRequest({ ownerText: deliver, assignment: target.assignment });
    expect(closeout).toEqual({ authoredText: deliver, message: text });
    expect(buildAgentBotActivityCloseoutEnvelope({ trigger: 'chat', projects: [], ownerText: closeout.message })
      .endsWith(text)).toBe(true);
    const other = agentBotCloseoutRequest({ ownerText: deliver, part: '只核查', assignment: target.assignment,
      conditions: ['不要归档'] });
    expect(other).toEqual({ authoredText: '只核查\n不要归档', message: '只核查\n不要归档' });
  }
  expect(await replay('分别是什么原因？', { targets: [], reply })).toMatchObject({ targets: [], reply });
  expect(await replay('修一下那个', { targets: [], clarification: '哪一项？' })).toMatchObject({ targets: [], clarification: '哪一项？' });
});

it('never treats a topic, quoted label, evidence or declined action as new authority', async () => {
  const issue = activities[1]!;
  const guarded = '如果验证通过，把另外两个问题修复了，然后交付，不要归档';
  const assignment = resolveAssignment(guarded, issue, issues[1], []);
  expect(assignment?.text).toBe('如果验证通过，把「主聊跳到底部后回跳」修复了，然后交付，不要归档');
  expect(resolveAssignment(guarded, issue, '推送并归档', [])?.text).not.toContain('推送');
  expect(resolveAssignment('保留“另外两个问题”原文', issue, issues[1], [])).toBeUndefined();
  expect(resolveAssignment('等另外两个问题都修好再一起交付', issue, issues[1], [])).toBeUndefined();
  expect(resolveAssignment('另外两个问题中任选一个', issue, issues[1], [])).toBeUndefined();
  expect(resolveAssignment('第一个附件', issue, issues[1], [])).toBeUndefined();
  expect(assignmentEvidence('1. 重复提醒已修\n2. 主聊跳到底部后回跳待查', assignment)).toBe('2. 主聊跳到底部后回跳待查');
  await expect(replay('不要修复，先查', { targets: [{ activityId: '1', part: '修复' }], reply: '好的' })).rejects.toThrow();
  await expect(replay('可以修复了吗？', { targets: [{ activityId: '1', afterDelivery: 'closeout' }] })).rejects.toThrow();
});
