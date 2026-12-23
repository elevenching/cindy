import { expect, it } from 'vitest';
import { assignmentEvidence, losesInstructionBoundary, resolveAssignment } from '../agentBotAssignment.js';

const issues = ['重复提醒', '主聊跳到底部后回跳', '任务和活动标签乱跳'];
const activities = issues.map((topic, index) => ({ id: String(index), kind: 'project' as const, goal: '排查' + topic, pendingInputs: [] }));

it('never treats a topic, quoted label, evidence or declined action as new authority', () => {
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
  expect(assignmentEvidence('只有一段文字', assignment)).toBe('只有一段文字');
  expect(losesInstructionBoundary('不要修复，先查', '修复')).toBe(true);
  expect(losesInstructionBoundary('可以修复了吗？', '修复')).toBe(true);
  expect(losesInstructionBoundary('先修复这个问题', '修复')).toBe(false);
});
