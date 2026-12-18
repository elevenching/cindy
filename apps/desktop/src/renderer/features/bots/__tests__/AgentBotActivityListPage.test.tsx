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
vi.mock('@/hooks/useWindowVisible', () => ({
  useWindowShown: () => true,
  useVisibleNow: () => Date.now(),
}));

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

function activityList(count: number): AgentBotActivityItem[] {
  return Array.from({ length: count }, (_, index) => ({
    rootId: `done-${index}`, title: `Done activity ${index}`, state: 'completed' as const,
    sessionId: null, updatedAt: index + 10, canSupplement: true, projects: [],
  }));
}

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
  it('groups activities by state in task-page sections and opens the selected activity', async () => {
    const open = vi.fn();
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={open} />);
    await screen.findByText('Waiting activity');
    const rows = screen.getAllByTestId('agent-activity-list-row');
    expect(rows.map(row => row.getAttribute('data-agent-activity-state'))).toEqual(['waiting', 'running', 'completed']);
    expect(screen.getByTestId('agent-activity-section-waiting').textContent).toContain('bots.activity.needsMe');
    expect(screen.getByTestId('agent-activity-section-active').textContent).toContain('bots.workspace.inProgress');
    expect(screen.getByTestId('agent-activity-section-completed').textContent).toContain('bots.workspace.done');
    expect(screen.getByText('bots.activity.executionSessionCount')).toBeTruthy();
    fireEvent.click(screen.getByText('Running activity'));
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rootId: 'running' }));
  });

  it('keeps long sections collapsed to the first five activities', async () => {
    h.list.mockImplementation(async (query) => query.archived ? [] : activityList(8));
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    await screen.findByText('Done activity 7');
    expect(screen.getAllByTestId('agent-activity-list-row')).toHaveLength(5);
    fireEvent.click(screen.getByText('bots.workspace.showMoreCount'));
    expect(screen.getAllByTestId('agent-activity-list-row')).toHaveLength(8);
    expect(screen.getByText('bots.glance.showLess')).toBeTruthy();
  });

  it('keeps archived activities behind the archive history and opens them', async () => {
    const open = vi.fn();
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={open} />);
    await screen.findByText('Waiting activity');
    expect(screen.queryByText('Archived activity')).toBeNull();
    fireEvent.click(screen.getByText('bots.activity.archiveHistory'));
    const archivedRow = await screen.findByText('Archived activity');
    expect(screen.getAllByTestId('agent-activity-list-row')).toHaveLength(4);
    fireEvent.click(archivedRow);
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rootId: 'old', archivedAt: 6 }));
  });

  it('filters goals by both project and title without rendering descriptions', async () => {
    const project = { ...active[1]!.projects[0]!, projectPath: '/work/cindy', projectName: 'Cindy' };
    h.list.mockImplementation(async query => query.archived ? [] : [active[0]!, {
      ...active[1]!, projects: [project], description: 'Private summary',
    }]);
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: '/work/cindy' } });
    expect(screen.getByText('Waiting activity')).toBeTruthy();
    expect(screen.queryByText('Running activity')).toBeNull();
    expect(screen.queryByText('Private summary')).toBeNull();
    fireEvent.change(screen.getByLabelText('bots.activity.search'), { target: { value: 'running' } });
    expect(screen.getByText('bots.activity.noMatch')).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } });
    expect(screen.getByText('Running activity')).toBeTruthy();
  });

  it('shows the localized failure reason on a failed activity row', async () => {
    h.list.mockImplementation(async (query) => query.archived ? [] : [{
      rootId: 'failed', title: 'Failed activity', state: 'failed', sessionId: 'lane-1', updatedAt: 5,
      canSupplement: true, projects: [],
      failureReason: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable',
    }]);
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    const row = await screen.findByTestId('agent-activity-list-row');
    expect(row.textContent).toContain('chat.subscriptionAccountError.unavailable');
  });

  it('shows a retry entry when the activity query fails', async () => {
    h.list.mockRejectedValue(new Error('offline'));
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('bots.activity.loadFailed · bots.activity.retry')).toBeTruthy());
  });
});
