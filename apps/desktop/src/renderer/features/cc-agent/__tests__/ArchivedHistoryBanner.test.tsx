// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { ArchivedHistoryBanner, archivedHistoryActive } from '../ArchivedHistoryBanner';

const unarchiveSession = vi.fn(async (_sessionId: string) => {});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../hooks/useSessionLifecycleActions', () => ({
  useSessionLifecycleActions: () => ({ unarchiveSession }),
}));

const archived = { id: 'task', status: 'archived' } as Session;
const active = { id: 'task', status: 'active' } as Session;

beforeEach(() => {
  unarchiveSession.mockClear();
});

afterEach(cleanup);

it('treats an archived session view as read-only history unless it is a read-only or companion lane', () => {
  expect(archivedHistoryActive(active)).toBe(false);
  expect(archivedHistoryActive(null)).toBe(false);
  expect(archivedHistoryActive(archived)).toBe(true);
  expect(archivedHistoryActive(archived, { readOnly: true })).toBe(false);
  expect(archivedHistoryActive(archived, { companionLane: true })).toBe(false);
});

it('explains the archived state and restores the session from the same page', async () => {
  render(<ArchivedHistoryBanner session={archived} />);
  expect(screen.getByText('ccAgent.archivedHistory.title')).toBeTruthy();
  expect(screen.getByText('ccAgent.archivedHistory.description')).toBeTruthy();
  fireEvent.click(screen.getByText('ccAgent.archivedHistory.restore'));
  await waitFor(() => expect(unarchiveSession).toHaveBeenCalledWith('task'));
});

it('keeps the explanation without a restore action when the task cannot be restored from here', () => {
  render(<ArchivedHistoryBanner session={archived} restorable={false} />);
  expect(screen.getByText('ccAgent.archivedHistory.title')).toBeTruthy();
  expect(screen.queryByText('ccAgent.archivedHistory.restore')).toBeNull();
});
