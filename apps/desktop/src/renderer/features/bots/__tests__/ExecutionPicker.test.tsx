// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DetailTitleSwitcher, type TaskTitleItem } from '../ExecutionPicker';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) };
});

const tasks: TaskTitleItem[] = [
  { session: { id: 'a', title: 'Task A' }, bucket: 'working' },
  { session: { id: 'a', title: 'Task A' }, bucket: 'working' },
  { session: { id: 'b', title: 'Task B', deviceLinkDeviceName: 'Mac-mini' }, bucket: 'snoozed' },
];

afterEach(cleanup);

describe('DetailTitleSwitcher', () => {
  it('dedupes repeated sessions, switches tasks and returns to the full list', () => {
    const onSelectTask = vi.fn();
    const onViewAll = vi.fn();
    render(<DetailTitleSwitcher title="Task A" tasks={tasks} selectedTaskId="a" selectedTaskDeviceId={null}
      onSelectTask={onSelectTask} onViewAll={onViewAll} />);
    const trigger = screen.getByRole('button', { name: 'Task A · bots.activity.executionSessions' });
    fireEvent.click(trigger);
    const picker = screen.getByRole('dialog');
    const choiceButtons = Array.from(picker.querySelectorAll('button'))
      .filter(button => button.textContent?.includes('Task'));
    expect(choiceButtons).toHaveLength(2);
    fireEvent.click(screen.getByText('Task B'));
    expect(onSelectTask).toHaveBeenCalledExactlyOnceWith('b', null);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'bots.activity.viewAll' }));
    expect(onViewAll).toHaveBeenCalledTimes(1);
  });

  it('dedupes the same session even when device metadata differs and keeps the selected copy', () => {
    const onSelectTask = vi.fn();
    render(<DetailTitleSwitcher title="Task A" selectedTaskId="a" selectedTaskDeviceId="mac"
      tasks={[
        { session: { id: 'a', title: 'Task A' }, bucket: 'working' },
        { session: { id: 'a', title: 'Task A', deviceLinkDeviceId: 'mac', deviceLinkDeviceName: 'Mac-mini' }, bucket: 'working' },
        { session: { id: 'b', title: 'Task B' }, bucket: 'working' },
      ]}
      onSelectTask={onSelectTask} onViewAll={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Task A · bots.activity.executionSessions' }));
    const choice = within(screen.getByRole('dialog')).getByText('Task A').closest('button');
    expect(choice?.getAttribute('aria-current')).toBe('true');
    fireEvent.click(choice!);
    expect(onSelectTask).toHaveBeenCalledExactlyOnceWith('a', 'mac');
  });

  it('hides an empty draft that reuses the current task title', () => {
    const onSelectTask = vi.fn();
    render(<DetailTitleSwitcher title="Task A" selectedTaskId="real" selectedTaskDeviceId={null}
      tasks={[
        { session: { id: 'draft', title: 'Task A', userSendAt: null, lastActivityAt: null, _count: { messages: 0 } }, bucket: 'inbox' },
        { session: { id: 'real', title: 'Task A', _count: { messages: 4 } }, bucket: 'working' },
        { session: { id: 'b', title: 'Task B' }, bucket: 'working' },
      ]}
      onSelectTask={onSelectTask} onViewAll={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Task A · bots.activity.executionSessions' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByText('Task A')).toHaveLength(1);
    fireEvent.click(within(dialog).getByText('Task A'));
    expect(onSelectTask).toHaveBeenCalledExactlyOnceWith('real', null);
  });

  it('keeps a plain title when there is only one unique task', () => {
    render(<DetailTitleSwitcher title="Task A" tasks={[tasks[0]!, tasks[1]!]} selectedTaskId="a"
      selectedTaskDeviceId={null} onSelectTask={vi.fn()} onViewAll={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /bots.activity.executionSessions/ })).toBeNull();
    expect(screen.getByText('Task A')).toBeTruthy();
  });
});
