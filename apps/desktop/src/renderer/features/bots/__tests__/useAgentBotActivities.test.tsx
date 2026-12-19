// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AgentBotActivityItem } from '../../../../shared/agentBotActivities';
import { clearSessionScroll, legacyActivityScrollKey, saveSessionScroll } from '@/lib/sessionScrollStore';
import { useAgentBotActivities } from '../useAgentBotActivities';

vi.mock('@/hooks/useWindowVisible', () => ({ useWindowShown: () => true }));

it('refreshes execution titles even when a rename arrives during the initial read', async () => {
  vi.useFakeTimers();
  const rows = (title: string): AgentBotActivityItem[] => [{
    rootId: 'root', title: 'Activity', sessionId: 'lane', updatedAt: 1, state: 'completed', canSupplement: true,
    projects: [{ id: 'project', title, sessionId: 'execution', phase: 'completed', progress: null, workbenchUrl: null, revision: 1 }],
  }];
  let finishInitialRead!: (rows: AgentBotActivityItem[]) => void;
  const initialRead = new Promise<AgentBotActivityItem[]>(resolve => { finishInitialRead = resolve; });
  const read = vi.fn(() => Promise.resolve(rows('New live title'))).mockReturnValueOnce(initialRead);
  let patch!: (event: { sessionId: string; patch: { title: string } }) => void;
  let project!: (event: { sessionId: string }) => void;
  const subscribe = () => () => {};
  vi.stubGlobal('electronAPI', {
    maker: {
      listAgentBotActivities: read, onBuddyActivityChanged: subscribe,
      onInputProjection: (listener: typeof project) => { project = listener; return subscribe(); },
      onInteractionRequest: subscribe, onInteractionDismissed: subscribe,
    },
    localDb: {
      messages: { onCreated: subscribe, onDeleted: subscribe },
      sessionsPush: { onPatched: (listener: typeof patch) => { patch = listener; return subscribe(); } },
    },
  });
  const hook = renderHook(() => useAgentBotActivities('bot', 'lead', 'root', true, true));
  try {
    patch({ sessionId: 'execution', patch: { title: 'New live title' } });
    await act(async () => finishInitialRead(rows('Dispatch title')));
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(hook.result.current.rows?.[0]?.projects[0]?.title).toBe('New live title');

    patch({ sessionId: 'unrelated', patch: { title: 'Other work' } });
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(read).toHaveBeenCalledTimes(2);

    read.mockResolvedValueOnce(rows('Manually renamed'));
    patch({ sessionId: 'execution', patch: { title: 'Manually renamed' } });
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(hook.result.current.rows?.[0]?.projects[0]?.title).toBe('Manually renamed');
    project({ sessionId: 'execution' });
    project({ sessionId: 'execution' });
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(read).toHaveBeenCalledTimes(4);
  } finally {
    hook.unmount();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each(['lane', null])('restores earlier pages only for the activity being read (%s)', async lane => {
  const subscribe = () => () => {};
  const key = lane ?? legacyActivityScrollKey('lead', 'first');
  const read = vi.fn(async ({ rootId, transcript }: { rootId: string; transcript: { before?: unknown } }) => [{
    rootId, sessionId: rootId === 'first' ? lane : null, projects: [],
    transcript: { messages: [{ clientId: transcript.before ? 'earlier' : 'recent' }],
      next: transcript.before ? null : { createdAt: 2, rowid: 2 } },
  }]);
  vi.stubGlobal('electronAPI', {
    maker: { listAgentBotActivities: read, onBuddyActivityChanged: subscribe,
      onInteractionRequest: subscribe, onInteractionDismissed: subscribe },
    localDb: { messages: { onCreated: subscribe, onDeleted: subscribe } },
  });
  const mount = (root: string) => renderHook(() => useAgentBotActivities('bot', 'lead', root, true, true));
  const first = mount('first');
  try {
    await act(async () => {});
    await act(async () => { await first.result.current.loadMore(); });
    saveSessionScroll(key, { windowAnchorKey: null, viewportTopKey: 'earlier', offset: 9, isNearBottom: false });
    first.unmount();
    const other = mount('second');
    await act(async () => {});
    expect(other.result.current.rows?.[0]?.transcript?.messages).toEqual([{ clientId: 'recent' }]);
    other.unmount();
    const back = mount('first');
    await act(async () => {});
    expect(back.result.current.rows?.[0]?.transcript?.messages).toEqual([{ clientId: 'earlier' }, { clientId: 'recent' }]);
    back.unmount();
  } finally {
    clearSessionScroll(key);
    vi.unstubAllGlobals();
  }
});

it.each(['list', 'summary', 'detail'])('refreshes %s when a direct execution asks or dismisses a question', async surface => {
  vi.useFakeTimers();
  const rows = (state: 'running' | 'waiting'): AgentBotActivityItem[] => [{
    rootId: 'root', title: 'Goal', sessionId: null, updatedAt: 1, state, canSupplement: true,
    projects: [{ id: 'project', title: 'Task', sessionId: 'execution', phase: state === 'waiting' ? 'waiting' : 'working',
      progress: null, workbenchUrl: null, revision: 1 }],
  }];
  const read = vi.fn().mockResolvedValueOnce(rows('running')).mockResolvedValueOnce(rows('waiting')).mockResolvedValue(rows('running'));
  const subscribe = () => () => {};
  let request!: (event: { sessionId: string }) => void;
  let dismiss!: typeof request;
  vi.stubGlobal('electronAPI', {
    maker: {
      listAgentBotActivities: read, onBuddyActivityChanged: subscribe,
      onInteractionRequest: (callback: typeof request) => { request = callback; return subscribe(); },
      onInteractionDismissed: (callback: typeof dismiss) => { dismiss = callback; return subscribe(); },
    },
    localDb: { messages: { onCreated: subscribe, onDeleted: subscribe } },
  });
  const hook = renderHook(() => useAgentBotActivities('bot', 'lead', surface === 'detail' ? 'root' : undefined,
    true, surface === 'detail', false, surface === 'summary' ? JSON.stringify(['root']) : undefined));
  try {
    request({ sessionId: 'execution' });
    await act(async () => {});
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(hook.result.current.rows?.[0]?.state).toBe('waiting');
    dismiss({ sessionId: 'other' });
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(read).toHaveBeenCalledTimes(2);
    dismiss({ sessionId: 'execution' });
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(hook.result.current.rows?.[0]?.state).toBe('running');
  } finally {
    hook.unmount();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
