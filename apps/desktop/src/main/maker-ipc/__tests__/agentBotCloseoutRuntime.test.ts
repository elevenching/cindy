import { reviewAgentBotActions } from '../agentBotDecisionReview.js';
import { expect, it, vi } from 'vitest';
import { createAgentBotCloseoutRuntime, readCloseoutResumeReceipt, type CloseoutExecution } from '../agentBotCloseoutRuntime.js';
import type { Session } from '@cindy/maker-core';
import { isPlainAgentBotActivityHistory, releaseAgentBotActivityRuntime, selectAgentBotCloseoutPath } from '../agentBotActivityCloseout.js';

it('uses host closeout for an idle question and routes linked or unresolved work to its activity', () => {
  const idle = { projectCount: 0, provenPlainChat: true, state: 'completed' as const, hasUnresolvedCloseout: false, hasPendingInteraction: false };
  expect(selectAgentBotCloseoutPath(idle)).toBe('fast');
  expect(selectAgentBotCloseoutPath({ ...idle, provenPlainChat: false })).toBe('agent');
  expect(selectAgentBotCloseoutPath({ ...idle, projectCount: 1 })).toBe('agent');
  expect(selectAgentBotCloseoutPath({ ...idle, hasUnresolvedCloseout: true })).toBe('agent');
  expect(selectAgentBotCloseoutPath({ ...idle, hasPendingInteraction: true })).toBe('agent');
});

it('restores only the current agent closeout receipt with the same lane and permission mode', () => {
  const receipt = { id: 'original', updatedAt: 12, inputRevision: '2:2', mode: 'agent' as const,
    phase: 'pending' as const, items: [], preserveDirtyWorktrees: true as const };
  const activity = { sessionId: 'lane', closeout: receipt };
  const authorization = { closeoutId: receipt.id, laneSessionId: 'lane', permissionMode: 'ask' };
  expect(readCloseoutResumeReceipt(activity, authorization, 'ask')).toBe(receipt);
  expect(readCloseoutResumeReceipt({ sessionId: 'lane' }, authorization, 'ask')).toBeUndefined();
  expect(readCloseoutResumeReceipt({ ...activity, closeout: { ...receipt, id: 'new-closeout' } }, authorization, 'ask')).toBeUndefined();
  expect(readCloseoutResumeReceipt({ ...activity, closeout: { ...receipt, phase: 'completed' } }, authorization, 'ask')).toBeUndefined();
  expect(readCloseoutResumeReceipt({ ...activity, sessionId: 'another-lane' }, authorization, 'ask')).toBeUndefined();
  expect(readCloseoutResumeReceipt(activity, authorization, 'bypassPermissions')).toBeUndefined();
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

it('preserves explicit viewed, remote_viewed, and unarchived closeout blocker reasons', async () => {
  const viewedExecution: CloseoutExecution = {
    sessionId: 'exec-viewed', title: 'Viewed execution',
    activities: [{ id: 'exec-viewed', kind: 'project', phase: 'completed', revision: 2, deliveryVisible: true }],
    status: 'active', busy: false, protected: false, worktree: { status: 'none' },
    result: { sessionId: 'exec-viewed', title: 'Viewed execution', state: 'pending', reason: 'viewed' },
  };
  const runtime = createAgentBotCloseoutRuntime({
    receipt: { id: 'closeout-2', updatedAt: 13, inputRevision: '3:1', phase: 'working', items: [] }, allowRetain: false,
    list: async () => ({
      executions: [viewedExecution],
      temporary: [{ sessionId: 'exec-viewed', hasRegistered: true, registeredCount: 1, hasUnregisteredEntries: false, activeIds: ['a'] }],
    }),
    archive: async () => viewedExecution.result,
    recycle: async () => [{ sessionId: 'exec-viewed', title: 'Viewed execution · Temp', resource: 'temporary', state: 'pending', reason: 'unarchived' }],
    persist: async () => undefined,
  });
  const assertCurrent = () => undefined;
  expect(await runtime.invoke({ action: 'recycle_temporary', session_id: 'exec-viewed' }, assertCurrent)).toEqual({
    ok: true,
    closeout: [{ sessionId: 'exec-viewed', title: 'Viewed execution · Temp', resource: 'temporary', state: 'pending', reason: 'unarchived' }],
  });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Blocked' }, assertCurrent)).toEqual({
    ok: false,
    errorCode: 'CLOSEOUT_BLOCKED',
    blockers: [
      { sessionId: 'exec-viewed', reason: 'viewed' },
      { sessionId: 'exec-viewed', reason: 'unarchived' },
      { sessionId: 'exec-viewed', reason: 'recycle' },
    ],
  });
});

it('reports busy when a retained execution becomes busy before finalization', async () => {
  const retainedExecution: CloseoutExecution = {
    sessionId: 'exec-retained', title: 'Retained execution',
    activities: [{ id: 'exec-retained', kind: 'project', phase: 'completed', revision: 2, deliveryVisible: true }],
    status: 'archived', busy: true, protected: false, worktree: { status: 'dirty_files', branch: 'activity', sourceBranch: 'dev' },
    result: { sessionId: 'exec-retained', title: 'Retained execution', state: 'retained', reason: 'files' },
  };
  const runtime = createAgentBotCloseoutRuntime({
    receipt: { id: 'closeout-3', updatedAt: 14, inputRevision: '4:1', phase: 'working', items: [] }, allowRetain: true,
    list: async () => ({ executions: [retainedExecution], temporary: [] }),
    archive: async () => retainedExecution.result,
    recycle: async () => [],
    persist: async () => undefined,
  });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Blocked by busy' }, () => undefined)).toEqual({
    ok: false,
    errorCode: 'CLOSEOUT_BLOCKED',
    blockers: [{ sessionId: 'exec-retained', reason: 'busy' }],
  });
});

it('requires an entirely settled text history and rejects any tool or unattributed input', () => {
  const id = 'agent-bot-activity-input:test';
  const input = { role: 'user', clientId: id, replyTo: null, completed: null };
  const answer = { role: 'assistant', clientId: null, replyTo: id, completed: 1 };
  expect(isPlainAgentBotActivityHistory([])).toBe(false);
  expect(isPlainAgentBotActivityHistory([input])).toBe(false);
  expect(isPlainAgentBotActivityHistory([input, answer])).toBe(true);
  expect(isPlainAgentBotActivityHistory([input, { ...answer, completed: 0 }])).toBe(false);
  expect(isPlainAgentBotActivityHistory([input, { ...answer, role: 'tool_use' }, answer])).toBe(false);
  expect(isPlainAgentBotActivityHistory([input, answer, { ...answer, replyTo: null }])).toBe(false);
  expect(isPlainAgentBotActivityHistory([input, answer, { ...answer, replyTo: 'unknown', completed: 0 }])).toBe(false);
  expect(isPlainAgentBotActivityHistory([input, answer, { ...input, clientId: 'unknown' }])).toBe(false);
});

it('only reports release after Maker removes the exact runtime and supports retrying a failed close', async () => {
  const live = { id: 'lane', getStatus: () => 'error' } as Session;
  const maker = {
    getSession: vi.fn<() => Session | undefined>().mockReturnValue(live),
    closeSessionIfCurrent: vi.fn<() => Promise<'closed' | undefined>>().mockResolvedValue('closed'),
  };
  const suppress = async <T>(_id: string, run: () => Promise<T>) => run();
  expect(await releaseAgentBotActivityRuntime(maker, live, suppress, false)).toBe('runtime');
  const teardown = { reason: 'navigation', requireRuntimeExit: true };
  expect(maker.closeSessionIfCurrent).toHaveBeenLastCalledWith(live, 'runtime-refresh', { onlyIfIdle: true, teardown });
  maker.getSession.mockReturnValue(undefined);
  expect(await releaseAgentBotActivityRuntime(maker, live, suppress, true)).toBeUndefined();
  expect(maker.closeSessionIfCurrent).toHaveBeenLastCalledWith(live, 'runtime-refresh', { onlyIfIdle: false, teardown });
});

it('does not authorize an additional operation or a subset of a required group', async () => {
  const signal = new AbortController().signal;
  const input = { text: '把前面两个活动收尾', candidates: [{ id: 'a', title: '采购' }, { id: 'b', title: '运输' }],
    requested: [{ id: 'a', action: 'closeout' as const }] };
  const review = async () => JSON.stringify({ scope: 'all', operations: input.candidates.map(({ id }) => ({ id, action: 'closeout', mode: 'now' })) });
  expect(await reviewAgentBotActions(input, review, signal)).toEqual([]);
  expect(await reviewAgentBotActions({ ...input, requested: [...input.requested, { id: 'b', action: 'closeout' }] }, review, signal))
    .toMatchObject([{ id: 'a' }, { id: 'b' }]);
  expect(await reviewAgentBotActions({ ...input, text: '把前面两个活动先推送再收尾' }, async () => '{"scope":"all","operations":[]}', signal)).toEqual([]);
});
