// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { StartupWorkRecoveryDialog } from '../StartupWorkRecoveryDialog';
import type { StartupWorkCandidate } from '../../../../shared/startupWorkRecovery';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'owner' }) }));
vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: () => {} }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
afterEach(cleanup);

function mount(suspended = false) {
  const item = (id: string, title: string, group: StartupWorkCandidate['group'] = null): StartupWorkCandidate =>
    ({ id, title, group, project: id + '-project', progress: 'Running tests', interruptedAt: Date.now() });
  const group = { id: 'a', title: 'Release activity' };
  const decide = vi.fn(async () => []);
  Object.assign(window, { electronAPI: { localDb: { sessions: {
    startupWorkRecovery: async () => ({
      id: 'batch',
      candidates: [item('one', 'First', group), item('two', 'Second', group), item('solo', 'Single child', { id: 'b', title: 'Solo activity' }),
        item('independent', 'Independent')],
    }),
    decideStartupWorkRecovery: decide,
  } } } });
  const onPendingChange = vi.fn();
  return { decide, onPendingChange, ...render(<StartupWorkRecoveryDialog suspended={suspended} onPendingChange={onPendingChange} />) };
}

it('selects a whole activity or a subset with the same startup decision', async () => {
  const { decide } = mount();
  await screen.findByRole('alertdialog');
  expect(screen.getAllByRole('checkbox')).toHaveLength(6);
  expect(screen.getByRole('checkbox', { name: 'Solo activity' })).toBeTruthy();
  expect(screen.queryByRole('checkbox', { name: 'Single child' })).toBeNull();
  expect(screen.getByText(/one-project · Running tests/)).toBeTruthy();
  expect(decide).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('checkbox', { name: 'Release activity' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Second' }));
  fireEvent.click(screen.getByRole('button', { name: 'chat.interruptedResumeDialog.resumeSelected' }));
  await waitFor(() => expect(decide).toHaveBeenCalledExactlyOnceWith('batch', ['one']));
});

it('selects and clears all, then confirms a durable pause with an empty selection', async () => {
  const { decide, onPendingChange, rerender } = mount(true);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  rerender(<StartupWorkRecoveryDialog suspended={false} onPendingChange={onPendingChange} />);
  await screen.findByRole('alertdialog');
  fireEvent.click(screen.getByRole('checkbox', { name: 'chat.interruptedResumeDialog.selectAll' }));
  expect((screen.getByRole('checkbox', { name: 'Independent' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'chat.interruptedResumeDialog.clearSelection' }));
  expect((screen.getByRole('checkbox', { name: 'Independent' }) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'chat.interruptedResumeDialog.pauseAll' }));
  await waitFor(() => expect(decide).toHaveBeenCalledExactlyOnceWith('batch', []));
});
