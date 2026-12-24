import { expect, it } from 'vitest';
import { goalObjective, goalProjectPlacement, goalTaskScope, goalOutcomePolicy } from '../agentBotGoalContext.js';
import { agentBotExecutionRequest } from '../agentBotActivityPolicy.js';

it('keeps project subdirectories and defaults only to the owning bot workspace', () => {
  expect(goalProjectPlacement({ projectDir: '/repo', workingDir: '/repo/app' }, '/bot'))
    .toEqual({ projectDir: '/repo', workingDir: '/repo/app' });
  expect(goalProjectPlacement({ projectDir: null }, '/bot')).toEqual({ projectDir: '/bot', workingDir: '/bot' });
  expect(goalProjectPlacement({ projectDir: null, workingDir: '/foreign' }, undefined).projectDir).toBeNull();
});

it('keeps free form goals and their limits independent of the lifecycle decision', () => {
  const target = goalOutcomePolicy('report')!;
  const request = { id: 'current', text: '按建议做离线演示，先给我看，不发布', constraints: ['离线'], target };
  const objective = goalObjective({ source: request.id, requests: [request] });
  expect(objective).toMatchObject({ request: request.text, disposition: 'report', constraints: ['离线'] });
  expect(goalOutcomePolicy('keep_open')).toEqual({ keepOpen: true });
  expect(goalOutcomePolicy('release')).toBeNull();
  expect(goalObjective({ source: 'old', requests: [request] })).toBeUndefined();
  expect(goalObjective({ source: request.id, requests: [{ ...request, target: goalOutcomePolicy('deliver')! }] }))
    .toMatchObject({ disposition: 'report_then_idle_review' });
});

it('exposes only resumable tasks bound to this user instruction', () => {
  const task = { activityId: 'a', sessionId: 'b', view: { revision: 5, title: 'design' }, inputIds: ['request'], closeoutContinuable: true };
  expect(goalTaskScope('request', [task, { ...task, held: true }, { ...task, superseded: true },
    { ...task, closeoutContinuation: {} }, { ...task, inputIds: ['old'] }, { ...task, closeoutContinuable: false }]))
    .toEqual([{ activityId: 'a', sessionId: 'b', title: 'design', revision: 5 }]);
});

it('provides delivery capabilities even without a project skill and keeps project work in the task', () => {
  const goal = { id: 'one', text: '改完交付并在 QA 验收', constraints: [] };
  const request = agentBotExecutionRequest([goal], '');
  expect(request.message).toBe(goal.text);
  expect(request.context).toContain('syncing its configured Git remote');
  expect(request.context).toContain('local, QA or human');
  expect(request.context).toContain('conditional checks');
  expect(request.context).toContain('create_task_worktree');
});
