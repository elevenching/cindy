// @vitest-environment jsdom
/**
 * Production entry: the real Bot automations list. Check that an existing
 * binding can be opened without a scheduler run, scope and routing stay
 * correct, and a rebound or unavailable task cannot open (unit, local fakes).
 * The scheduler history and right-sidebar tests alone do not cover this entry.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';
import { BotAutomationsSettings } from '../BotAutomationsSettings';
import type { BotProfile } from '../botStore';

const f = vi.hoisted(() => ({
  navigate: vi.fn(), read: vi.fn(), openTab: vi.fn(), error: vi.fn(),
  schedules: [] as Schedule[],
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => f.navigate }));
vi.mock('../botPronounContext', () => ({ useBotTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../scheduler/hooks/useSchedules', () => ({ useSchedules: () => ({ schedules: f.schedules }) }));
vi.mock('@/lib/sessionService', () => ({ get: f.read }));
vi.mock('@/lib/toast', () => ({ toast: { error: f.error } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/features/right-sidebar/lib/openDispatchedTaskTab', () => ({ openDispatchedTaskTab: f.openTab }));

const workspace = '/profile/owners/me/bots/cindy-default/workspace';
const bot = { id: 'cindy-default', name: 'Cindy', sessions: [{ id: 'canonical', role: 'canonical' }] } as BotProfile;
const schedule = (values: Partial<Schedule> = {}): Schedule => ({
  id: 'inspection', name: '巡检', status: 'active', source: 'user', workspaceKind: 'project',
  manual: true, workingDir: workspace, targetSessionId: 'target', ...values,
} as Schedule);

function renderSettings(allowSessionOpen = true) {
  return render(<BotAutomationsSettings bot={bot} allowSessionOpen={allowSessionOpen} />);
}
const sessionButton = () => screen.getByRole('button', { name: 'scheduler.runs.openSession' });

beforeEach(() => {
  vi.clearAllMocks();
  f.schedules = [schedule()];
  f.read.mockReset().mockResolvedValue({ id: 'target', status: 'active', workspaceKind: 'project', workingDir: workspace });
});
afterEach(cleanup);

it.each([undefined, 1700000000000])('opens the exact bound task with or without past triggers (%s)', async (lastFiredAt) => {
  f.schedules = [schedule({ lastFiredAt })];
  renderSettings();
  fireEvent.click(sessionButton());
  await waitFor(() => expect(f.openTab).toHaveBeenCalledWith('target', null, expect.any(Function)));
  expect(f.navigate).toHaveBeenCalledWith('/bots/cindy-default/session/canonical');
  expect(f.read).toHaveBeenCalledExactlyOnceWith('target');
});

it('preserves ordinary navigation for the canonical task and for a project-external binding', async () => {
  f.schedules = [
    schedule({ id: 'canonical-schedule', name: '主聊天', targetSessionId: 'canonical' }),
    schedule({ id: 'outside', name: '另一个项目', targetSessionId: 'ordinary' }),
  ];
  f.read.mockImplementation(async (id: string) => ({
    id, status: 'active', workspaceKind: 'project', workingDir: id === 'ordinary' ? '/projects/ordinary' : workspace,
  }));
  renderSettings();
  fireEvent.click(within(screen.getByText('主聊天').closest('li')!).getByRole('button', { name: 'scheduler.runs.openSession' }));
  await waitFor(() => expect(f.navigate).toHaveBeenCalledWith('/bots/cindy-default/session/canonical'));
  fireEvent.click(within(screen.getByText('另一个项目').closest('li')!).getByRole('button', { name: 'scheduler.runs.openSession' }));
  await waitFor(() => expect(f.navigate).toHaveBeenCalledWith('/cc-agent/ordinary'));
  expect(f.openTab).not.toHaveBeenCalled();
});

it('withholds the entry for unrelated, unbound and remote settings', () => {
  f.schedules = [
    schedule({ name: '别的伙伴', workingDir: '/profile/owners/me/bots/other/workspace' }),
    schedule({ id: 'global', name: '普通项目', workingDir: '/projects/ordinary' }),
    schedule({ id: 'unbound', name: '未绑定', targetSessionId: undefined }),
  ];
  const { rerender } = renderSettings();
  expect(screen.queryByText('别的伙伴')).toBeNull();
  expect(screen.queryByText('普通项目')).toBeNull();
  expect(screen.getByText('未绑定')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'scheduler.runs.openSession' })).toBeNull();
  f.schedules = [schedule()];
  rerender(<BotAutomationsSettings bot={bot} allowSessionOpen={false} />);
  expect(screen.queryByRole('button', { name: 'scheduler.runs.openSession' })).toBeNull();
});

it('drops a stale result if the automation rebinds during the lookup', async () => {
  let resolve!: (session: unknown) => void;
  f.read.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  const { rerender } = renderSettings();
  fireEvent.click(sessionButton());
  f.schedules = [schedule({ targetSessionId: 'replacement' })];
  rerender(<BotAutomationsSettings bot={bot} allowSessionOpen />);
  await act(async () => resolve({ id: 'target', status: 'active', workingDir: workspace }));
  expect(f.openTab).not.toHaveBeenCalled();
  expect(f.navigate).not.toHaveBeenCalled();
  expect((sessionButton() as HTMLButtonElement).disabled).toBe(false);
});

it('reports a deleted task without opening or changing the automation', async () => {
  f.read.mockResolvedValueOnce({ id: 'target', status: 'deleted' });
  renderSettings();
  fireEvent.click(sessionButton());
  await waitFor(() => expect(f.error).toHaveBeenCalledWith('scheduler.runs.sessionDeleted'));
  expect(f.openTab).not.toHaveBeenCalled();
  expect(f.navigate).not.toHaveBeenCalled();
});
