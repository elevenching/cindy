import { expect, it, vi } from 'vitest';
import { createAgentBotCloseoutRuntime, type CloseoutExecution } from '../agentBotCloseoutRuntime.js';
import { selectAgentBotCloseoutPath } from '../agentBotActivityCloseout.js';

it('uses host closeout for an idle question and routes linked or unresolved work to its activity', () => {
  const idle = { projectCount: 0, state: 'completed' as const, hasUnresolvedCloseout: false, hasPendingInteraction: false };
  expect(selectAgentBotCloseoutPath(idle)).toBe('fast');
  expect(selectAgentBotCloseoutPath({ ...idle, projectCount: 1 })).toBe('agent');
  expect(selectAgentBotCloseoutPath({ ...idle, hasUnresolvedCloseout: true })).toBe('agent');
  expect(selectAgentBotCloseoutPath({ ...idle, hasPendingInteraction: true })).toBe('agent');
});

it('closes a query and a project through bounded tools, then rechecks blockers before finalization', async () => {
  const execution = (id: string, kind: 'query' | 'project', worktree: CloseoutExecution['worktree']): CloseoutExecution => ({
    sessionId: id, title: id, activities: [{ id, kind, phase: 'completed', revision: 2, deliveryVisible: true }],
    status: 'active', busy: false, protected: false, worktree,
    result: { sessionId: id, title: id, state: 'pending', reason: 'recycle' },
  });
  const query = execution('query', 'query', { status: 'none' });
  const project = execution('project', 'project', { status: 'clean_merged', branch: 'activity', sourceBranch: 'dev' });
  const temp = { sessionId: 'lane', hasRegistered: true, registeredCount: 1, hasUnregisteredEntries: false, activeIds: ['registered'] };
  const archive = vi.fn(async (sessionId: string) => {
    const target = sessionId === query.sessionId ? query : project;
    target.status = 'archived';
    target.result = { sessionId, title: target.title, state: target === project ? 'recycled' : 'archived' };
    return target.result;
  });
  const recycle = vi.fn(async () => {
    temp.hasRegistered = false;
    return [{ sessionId: 'lane', title: 'Temporary', resource: 'temporary' as const, state: 'recycled' as const }];
  });
  const persist = vi.fn(async () => undefined);
  const runtime = createAgentBotCloseoutRuntime({
    receipt: { id: 'closeout', updatedAt: 12, inputRevision: '2:2', phase: 'working', items: [] }, allowRetain: false,
    list: async () => ({ executions: [query, project], temporary: [temp] }), archive, recycle, persist,
  });
  const assertCurrent = () => undefined;
  expect(await runtime.invoke({ action: 'inspect_closeout' }, assertCurrent)).toMatchObject({ ok: true, closeout: { executions: [query, project] } });
  expect(await runtime.invoke({ action: 'archive_execution', session_ids: ['query', 'foreign'] }, assertCurrent))
    .toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
  expect(await runtime.invoke({ action: 'archive_execution', preserve_dirty_worktree: true }, assertCurrent))
    .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  expect(archive).not.toHaveBeenCalled();
  expect(await runtime.invoke({ action: 'commit_closeout' }, assertCurrent)).toMatchObject({ ok: false, errorCode: 'CLOSEOUT_BLOCKED' });
  expect(await runtime.invoke({ action: 'archive_execution' }, assertCurrent)).toMatchObject({ ok: true });
  expect(await runtime.invoke({ action: 'recycle_temporary', session_id: 'lane' }, assertCurrent)).toMatchObject({ ok: true });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Finished' }, assertCurrent)).toEqual({ ok: true, staged: true });
  expect(runtime.receipt()).toMatchObject({ phase: 'ready', summary: 'Finished' });
  expect(await runtime.canFinalize()).toBe(true);
  project.busy = true;
  expect(await runtime.canFinalize()).toBe(false);
});
