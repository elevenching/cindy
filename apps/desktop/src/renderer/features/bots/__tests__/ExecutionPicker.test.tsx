// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

  it('keeps the same session on different devices as separate choices', () => {
    const onSelectTask = vi.fn();
    render(<DetailTitleSwitcher title="Task A" selectedTaskId="a" selectedTaskDeviceId="mac"
      tasks={[
        { session: { id: 'a', title: 'Task A' }, bucket: 'working' },
        { session: { id: 'a', title: 'Task A', deviceLinkDeviceId: 'mac', deviceLinkDeviceName: 'Mac-mini' }, bucket: 'working' },
      ]}
      onSelectTask={onSelectTask} onViewAll={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Task A · bots.activity.executionSessions' }));
    fireEvent.click(screen.getByText('Mac-mini'));
    expect(onSelectTask).toHaveBeenCalledExactlyOnceWith('a', 'mac');
  });

  it('keeps a plain title when there is only one unique task', () => {
    render(<DetailTitleSwitcher title="Task A" tasks={[tasks[0]!, tasks[1]!]} selectedTaskId="a"
      selectedTaskDeviceId={null} onSelectTask={vi.fn()} onViewAll={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /bots.activity.executionSessions/ })).toBeNull();
    expect(screen.getByText('Task A')).toBeTruthy();
  });
});
