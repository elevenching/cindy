// @vitest-environment jsdom

// Unit tier. Exercise the activity detail's live session-title subscription, including the initial read race.
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AgentBotActivityItem } from '../../../../shared/agentBotActivities';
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
  const subscribe = () => () => {};
  vi.stubGlobal('electronAPI', {
    maker: {
      listAgentBotActivities: read, onBuddyActivityChanged: subscribe,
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
  } finally {
    hook.unmount();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
