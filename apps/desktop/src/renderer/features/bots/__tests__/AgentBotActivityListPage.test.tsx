// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBotActivityItem, AgentBotActivityQuery } from '../../../../shared/agentBotActivities';

const h = vi.hoisted(() => ({
  list: vi.fn<(query: AgentBotActivityQuery) => Promise<AgentBotActivityItem[]>>(),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) };
});
vi.mock('@/hooks/useWindowVisible', () => ({ useWindowShown: () => true }));

const { AgentBotActivityListPage } = await import('../AgentBotActivityListPage');

const active: AgentBotActivityItem[] = [
  { rootId: 'running', title: 'Running activity', state: 'running', sessionId: 'lane-1', updatedAt: 5,
    canSupplement: true, projects: [] },
  { rootId: 'waiting', title: 'Waiting activity', state: 'waiting', sessionId: 'lane-2', updatedAt: 4,
    canSupplement: true, projects: [{ id: 'p1', title: 'Task one', phase: 'waiting', sessionId: 'task-1',
      progress: null, workbenchUrl: null, revision: 1 }] },
  { rootId: 'done', title: 'Done activity', state: 'completed', sessionId: null, updatedAt: 3,
    canSupplement: true, projects: [] },
];
const archived: AgentBotActivityItem[] = [
  { rootId: 'old', title: 'Archived activity', state: 'completed', sessionId: null, updatedAt: 2,
    archivedAt: 6, canSupplement: true, projects: [] },
];

beforeEach(() => {
  const subscribe = () => () => {};
  h.list.mockReset().mockImplementation(async (query) => query.archived ? archived : active);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    localDb: {
      messages: { onCreated: subscribe, onDeleted: subscribe },
    },
    maker: {
      listAgentBotActivities: h.list,
      onBuddyActivityChanged: subscribe,
      onInteractionRequest: subscribe,
      onInteractionDismissed: subscribe,
    },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AgentBotActivityListPage', () => {
  it('lists activities by state priority with a count and opens the selected activity', async () => {
    const open = vi.fn();
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={open} />);
    await screen.findByText('Waiting activity');
    const rows = screen.getAllByTestId('agent-activity-list-row');
    expect(rows.map(row => row.getAttribute('data-agent-activity-state'))).toEqual(['waiting', 'running', 'completed']);
    expect(screen.getByTestId('agent-activity-count').textContent).toBe('3');
    expect(screen.getByText('bots.activity.executionSessionCount')).toBeTruthy();
    fireEvent.click(screen.getByText('Running activity'));
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rootId: 'running' }));
  });

  it('keeps archived activities behind the archive history and opens them', async () => {
    const open = vi.fn();
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={open} />);
    await screen.findByText('Waiting activity');
    fireEvent.click(screen.getByText('bots.activity.archiveHistory'));
    const archivedRow = await screen.findByText('Archived activity');
    expect(screen.getAllByTestId('agent-activity-list-row')).toHaveLength(4);
    fireEvent.click(archivedRow);
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rootId: 'old', archivedAt: 6 }));
  });

  it('shows a retry entry when the activity query fails', async () => {
    h.list.mockRejectedValue(new Error('offline'));
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('bots.activity.loadFailed · bots.activity.retry')).toBeTruthy());
  });
});
