// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import {
  AgentBotTaskListView,
  partitionAgentBotTasks,
  type AgentBotTaskGoalInfo,
} from '../AgentBotTaskListView';
import type { BotWorkspaceTaskItem } from '../useBotWorkspaceData';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) =>
    opts && 'total' in opts ? `${key}:${String(opts.shown)}/${String(opts.total)}` : key }),
}));

function makeTask(id: string, title: string, status: BotWorkspaceTaskItem['status'], extra: Partial<BotWorkspaceTaskItem> = {}): BotWorkspaceTaskItem {
  return {
    session: {
      id,
      title,
      agentKind: 'codex',
      status: status === 'done' ? 'archived' : 'active',
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T01:00:00Z',
      workingDir: '/work/cindy',
    } as Session,
    bucket: status === 'running' ? 'working' : status === 'snoozed' ? 'snoozed' : status === 'done' ? 'archived' : 'inbox',
    status,
    inboxSection: null,
    attention: null,
    unreadDone: false,
    isRunning: status === 'running',
    automatic: false,
    activityAt: 100,
    workingPhase: null,
    compactDetail: null,
    startedAtMs: null,
    ...extra,
  };
}

afterEach(() => {
  cleanup();
});

describe('AgentBotTaskListView', () => {
  it('partitions tasks across open, done and archived queues while preserving real archived total', () => {
    const running = makeTask('t-1', 'Compare versions', 'running');
    const finishedActive = makeTask('t-2', 'Review diffs', 'pending', { unreadDone: true });
    const archivedSlice = [makeTask('t-3', 'Old task', 'done')];
    const goals = new Map<string, AgentBotTaskGoalInfo>([
      ['t-1', { rootId: 'g-1', title: 'Sync deps', phase: 'working' }],
      ['t-2', { rootId: 'g-1', title: 'Sync deps', phase: 'completed' }],
    ]);
    const partitioned = partitionAgentBotTasks({
      sidebarTasks: [running, finishedActive],
      snoozed: [],
      archived: archivedSlice,
      archivedCount: 191,
    }, goals);
    expect(partitioned.open.map(item => item.session.id)).toEqual(['t-1']);
    expect(partitioned.done.map(item => item.session.id)).toEqual(['t-2']);
    expect(partitioned.archived.map(item => item.session.id)).toEqual(['t-3']);
    expect(partitioned.archivedCount).toBe(191);
  });

  it('retains linked completed sessions outside the inbox and ignores unrelated hidden sessions', () => {
    const linked = makeTask('linked', 'Report', null, { bucket: null });
    const hidden = makeTask('other', 'Silent run', null, { bucket: null });
    const queues = partitionAgentBotTasks({
      allTasks: [linked, hidden], sidebarTasks: [], snoozed: [], archived: [], archivedCount: 0,
    }, new Map([['linked', { rootId: 'g', title: 'Analysis', phase: 'completed' }]]));
    expect(queues.done).toEqual([linked]);
    expect(queues.open).toEqual([]);
  });

  it('filters by queue and search across task title, project and goal, keeping badges non-stretching', () => {
    const open = [makeTask('t-1', 'Compare versions', 'running')];
    const done = [makeTask('t-2', 'Review diffs', 'pending', { unreadDone: true })];
    const archived = [makeTask('t-3', 'Old task', 'done')];
    const goals = new Map<string, AgentBotTaskGoalInfo>([
      ['t-1', { rootId: 'g-1', title: 'Sync deps', phase: 'working' }],
    ]);
    const sourceLabels = new Map<string, string>([[':t-1', 'Cindy']]);
    const onOpenTask = vi.fn();
    const onLoadMore = vi.fn();
    render(
      <AgentBotTaskListView
        open={open}
        done={done}
        archived={archived}
        archivedCount={191}
        goalBySessionId={goals}
        sourceLabels={sourceLabels}
        onLoadMore={onLoadMore}
        onOpenTask={onOpenTask}
      />,
    );
    expect(screen.getByTestId('agent-bot-task-queue-open').textContent).toContain('1');
    expect(screen.getByTestId('agent-bot-task-queue-done').textContent).toContain('1');
    expect(screen.getByTestId('agent-bot-task-queue-archived').textContent).toContain('191');

    const row = screen.getByTestId('agent-bot-task-row');
    expect(row.textContent).toContain('Cindy · Sync deps');
    const badge = within(row).getByText('bots.workspace.inProgress');
    expect(badge.className).toContain('shrink-0');

    fireEvent.click(row);
    expect(onOpenTask).toHaveBeenCalledExactlyOnceWith(open[0]);

    fireEvent.change(screen.getByLabelText('bots.activity.taskSearchPlaceholder'), { target: { value: 'sync deps' } });
    expect(screen.getAllByTestId('agent-bot-task-row')).toHaveLength(1);

    fireEvent.change(screen.getByLabelText('bots.activity.taskSearchPlaceholder'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('agent-bot-task-queue-archived'));
    expect(screen.getByText('Old task')).toBeTruthy();
    fireEvent.click(screen.getByText('bots.glance.showMore'));
    expect(onLoadMore).toHaveBeenCalledOnce();
    expect(screen.getByText('bots.activity.archivedSliceHint:1/191')).toBeTruthy();
  });
});
