// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBotActivityItem, AgentBotActivityQuery } from '../../../../shared/agentBotActivities';

const h = vi.hoisted(() => ({
  list: vi.fn<(query: AgentBotActivityQuery) => Promise<AgentBotActivityItem[]>>(),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) =>
        options && 'count' in options ? `${key}:${String(options.count)}` : key,
      i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
    }),
  };
});
vi.mock('@/hooks/useWindowVisible', () => ({
  useWindowShown: () => true,
  useVisibleNow: () => Date.now(),
}));

const { AgentBotActivityListPage } = await import('../AgentBotActivityListPage');

const active: AgentBotActivityItem[] = [
  {
    rootId: 'running',
    title: 'Running activity',
    state: 'running',
    sessionId: 'lane-1',
    updatedAt: 5,
    canSupplement: true,
    projects: [
      { id: 'p-r1', title: 'Compare deps', phase: 'working', sessionId: 'task-r1', progress: 'Running checks', workbenchUrl: null, projectPath: '/work/cindy', projectName: 'Cindy', revision: 1 },
      { id: 'p-r2', title: 'Initial diff', phase: 'completed', sessionId: 'task-r2', progress: null, workbenchUrl: null, projectPath: '/work/cindy', projectName: 'Cindy', revision: 1 },
    ],
  },
  {
    rootId: 'waiting',
    title: 'Waiting activity',
    state: 'waiting',
    sessionId: 'lane-2',
    updatedAt: 4,
    canSupplement: true,
    projects: [
      { id: 'p-w1', title: 'Task one', phase: 'waiting', sessionId: 'task-1', progress: null, workbenchUrl: null, projectPath: '/work/buildr', projectName: 'Buildr', revision: 1 },
    ],
  },
  {
    rootId: 'paused',
    title: 'Paused activity',
    state: 'waiting',
    followUp: { anchor: 'a-1', revision: 1, state: 'paused' },
    sessionId: null,
    updatedAt: 3,
    canSupplement: true,
    projects: [],
  },
  {
    rootId: 'blocked',
    title: 'Blocked closeout goal',
    state: 'completed',
    sessionId: null,
    updatedAt: 6,
    canSupplement: true,
    projects: [
      { id: 'p-b1', title: 'Fix stats', phase: 'completed', sessionId: 'task-b1', progress: null, workbenchUrl: null, projectPath: '/work/cindy', projectName: 'Cindy', revision: 1 },
    ],
    closeout: {
      id: 'c-1', updatedAt: 6, inputRevision: '1:1', phase: 'pending',
      items: [{ sessionId: 'task-b1', title: 'Fix stats', state: 'pending', reason: 'unmerged' }],
    },
  },
  {
    rootId: 'lost',
    title: 'Dispatch failed goal',
    state: 'failed',
    failureReason: 'dispatch unavailable',
    sessionId: null,
    updatedAt: 7,
    canSupplement: true,
    projects: [],
  },
  {
    rootId: 'done',
    title: 'Done activity',
    state: 'completed',
    sessionId: null,
    updatedAt: 2,
    canSupplement: true,
    projects: [],
  },
];

const archived: AgentBotActivityItem[] = [
  {
    rootId: 'old',
    title: 'Archived activity',
    state: 'completed',
    sessionId: null,
    updatedAt: 1,
    archivedAt: 8,
    canSupplement: true,
    projects: [],
  },
];

function activityList(count: number): AgentBotActivityItem[] {
  return Array.from({ length: count }, (_, index) => ({
    rootId: `run-${index}`,
    title: `Running activity ${index}`,
    state: 'running' as const,
    sessionId: null,
    updatedAt: index + 10,
    canSupplement: true,
    projects: [],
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
  vi.useRealTimers();
  cleanup();
  vi.clearAllMocks();
});

describe('AgentBotActivityListPage', () => {
  it('shows active filter counts consistent with waiting, progress, and exception buckets', async () => {
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    await screen.findByText('Running activity');
    expect(screen.getByTestId('agent-activity-filter-active').textContent).toContain('5');
    expect(screen.getByTestId('agent-activity-filter-waiting').textContent).toContain('2');
    expect(screen.getByTestId('agent-activity-filter-progress').textContent).toContain('1');
    expect(screen.getByTestId('agent-activity-filter-exception').textContent).toContain('2');
    expect(screen.getByTestId('agent-activity-filter-delivered').textContent).toContain('1');
    expect(screen.getByTestId('agent-activity-filter-archived').textContent).toContain('1');

    fireEvent.click(screen.getByTestId('agent-activity-filter-exception'));
    const exceptionRows = screen.getAllByTestId('agent-activity-list-row');
    expect(exceptionRows.map(row => row.getAttribute('data-agent-activity-kind'))).toEqual(['dispatch_failed', 'blocked']);

    fireEvent.click(screen.getByTestId('agent-activity-filter-delivered'));
    expect(screen.getAllByTestId('agent-activity-list-row')).toHaveLength(1);
    expect(screen.getByText('Done activity')).toBeTruthy();

    fireEvent.click(screen.getByTestId('agent-activity-filter-archived'));
    expect(screen.getByText('Archived activity')).toBeTruthy();
  });

  it('filters goals by project chips including unassigned and by search query', async () => {
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    await screen.findByText('Running activity');
    const chips = screen.getByTestId('agent-activity-project-filters');
    fireEvent.click(within(chips).getByText('Buildr'));
    expect(screen.getByText('Waiting activity')).toBeTruthy();
    expect(screen.queryByText('Running activity')).toBeNull();

    fireEvent.click(within(chips).getByText('bots.activity.filters.unassigned'));
    expect(screen.getByText('Paused activity')).toBeTruthy();
    expect(screen.getByText('Dispatch failed goal')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('bots.activity.search'), { target: { value: 'running' } });
    expect(screen.getByText('bots.activity.noMatch')).toBeTruthy();
    fireEvent.click(screen.getByText('bots.activity.filters.clear'));
    expect(screen.getByText('Running activity')).toBeTruthy();
  });

  it('opens the task preview on hover, stays open when entering popover, pins on click, and launches task', async () => {
    const openTask = vi.fn();
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} onOpenTask={openTask} />);
    await screen.findByText('Running activity');
    vi.useFakeTimers();

    const row = screen.getByText('Running activity').closest('[data-testid="agent-activity-list-row"]')!;
    const countBtn = within(row as HTMLElement).getByTestId('agent-activity-task-count');

    fireEvent.pointerEnter(countBtn, { pointerType: 'mouse' });
    const peek = screen.getByTestId('agent-bot-goal-task-peek');
    expect(peek.getAttribute('data-pinned')).toBe('false');
    expect(within(peek).getAllByTestId('agent-bot-goal-task-peek-row')).toHaveLength(2);

    fireEvent.pointerLeave(countBtn);
    vi.advanceTimersByTime(100);
    fireEvent.pointerEnter(peek);
    act(() => { vi.advanceTimersByTime(400); });
    expect(screen.getByTestId('agent-bot-goal-task-peek')).toBeTruthy();

    fireEvent.click(countBtn);
    expect(screen.getByTestId('agent-bot-goal-task-peek').getAttribute('data-pinned')).toBe('true');
    fireEvent.pointerLeave(peek);
    act(() => { vi.advanceTimersByTime(400); });
    expect(screen.getByTestId('agent-bot-goal-task-peek')).toBeTruthy();

    fireEvent.click(within(peek).getAllByTestId('agent-bot-goal-task-peek-row')[0]!);
    expect(openTask).toHaveBeenCalledExactlyOnceWith('task-r1', expect.objectContaining({ rootId: 'running' }));
    expect(screen.queryByTestId('agent-bot-goal-task-peek')).toBeNull();

    fireEvent.click(countBtn);
    expect(screen.getByTestId('agent-bot-goal-task-peek')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('agent-bot-goal-task-peek')).toBeNull();
  });

  it('triggers supplement and new goal callbacks without opening the drawer on supplement click', async () => {
    const open = vi.fn();
    const supplement = vi.fn();
    const newGoal = vi.fn();
    render(
      <AgentBotActivityListPage
        botId="bot-1"
        sessionId="main"
        enabled
        onOpen={open}
        onSupplement={supplement}
        onNewGoal={newGoal}
      />,
    );
    await screen.findByText('Running activity');
    const row = screen.getByText('Running activity').closest('[data-testid="agent-activity-list-row"]')!;
    fireEvent.click(within(row as HTMLElement).getByTestId('agent-activity-supplement'));
    expect(supplement).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rootId: 'running' }));
    expect(open).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('agent-activity-new-goal'));
    expect(newGoal).toHaveBeenCalledOnce();
  });

  it('shows load more when pagination has more goals and labels counts with plus', async () => {
    h.list.mockImplementation(async (query) => query.archived ? [] : activityList(40));
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    await screen.findByText('Running activity 39');
    expect(screen.getByTestId('agent-activity-filter-active').textContent).toContain('40+');
    expect(screen.getByText('bots.glance.showMore')).toBeTruthy();
  });

  it('shows the exact archived total across archive pages and keeps it after loading more', async () => {
    const allArchived: AgentBotActivityItem[] = Array.from({ length: 191 }, (_, index) => ({
      rootId: `archived-${index}`,
      title: `Archived goal ${index}`,
      state: 'completed',
      sessionId: null,
      updatedAt: index,
      archivedAt: 1000 - index,
      canSupplement: false,
      projects: [],
    }));
    h.list.mockImplementation(async (query) => {
      if (!query.archived) return active;
      const start = query.olderThan
        ? allArchived.findIndex(item => item.rootId === query.olderThan!.rootId) + 1
        : 0;
      const page = allArchived.slice(start, start + 40);
      return start === 0 ? page.map((item, index) => index === 0 ? { ...item, archivedTotal: 191 } : item) : page;
    });
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    await screen.findByText('Running activity');
    const archivedTab = () => screen.getByTestId('agent-activity-filter-archived');
    await waitFor(() => expect(archivedTab().textContent).toContain('191'));
    expect(archivedTab().textContent).not.toContain('+');

    fireEvent.click(archivedTab());
    await screen.findByText('Archived goal 0');
    expect(screen.getAllByTestId('agent-activity-list-row')).toHaveLength(40);
    expect(archivedTab().textContent).toContain('191');

    fireEvent.click(screen.getByText('bots.glance.showMore'));
    await waitFor(() => expect(screen.getAllByTestId('agent-activity-list-row')).toHaveLength(80));
    expect(screen.getByText('Archived goal 40')).toBeTruthy();
    expect(archivedTab().textContent).toContain('191');
    expect(archivedTab().textContent).not.toContain('+');

    for (const expectedRows of [120, 160, 191]) {
      fireEvent.click(screen.getByText('bots.glance.showMore'));
      await waitFor(() => expect(screen.getAllByTestId('agent-activity-list-row')).toHaveLength(expectedRows));
      expect(archivedTab().textContent).toContain('191');
      expect(archivedTab().textContent).not.toContain('+');
    }
    expect(screen.queryByText('bots.glance.showMore')).toBeNull();
  });

  it('derives the archived total from all pages when the list response does not include it', async () => {
    const allArchived: AgentBotActivityItem[] = Array.from({ length: 95 }, (_, index) => ({
      rootId: `legacy-${index}`,
      title: `Legacy archived goal ${index}`,
      state: 'completed',
      sessionId: null,
      updatedAt: index,
      archivedAt: 2000 - index,
      canSupplement: false,
      projects: [],
    }));
    h.list.mockImplementation(async (query) => {
      if (!query.archived) return active;
      const start = query.olderThan
        ? allArchived.findIndex(item => item.rootId === query.olderThan!.rootId) + 1
        : 0;
      return allArchived.slice(start, start + 40);
    });
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    await screen.findByText('Running activity');
    const archivedTab = () => screen.getByTestId('agent-activity-filter-archived');
    await waitFor(() => expect(archivedTab().textContent).toContain('95'), { timeout: 3000 });
    expect(archivedTab().textContent).not.toContain('+');
    expect(h.list).toHaveBeenCalledWith(expect.objectContaining({ archived: true, olderThan: { rootId: 'legacy-39', updatedAt: 1961 } }));
    expect(h.list).toHaveBeenCalledWith(expect.objectContaining({ archived: true, olderThan: { rootId: 'legacy-79', updatedAt: 1921 } }));
  });

  it('shows a retry entry when the activity query fails', async () => {
    h.list.mockRejectedValue(new Error('offline'));
    render(<AgentBotActivityListPage botId="bot-1" sessionId="main" enabled onOpen={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('bots.activity.loadFailed · bots.activity.retry')).toBeTruthy());
  });
});
