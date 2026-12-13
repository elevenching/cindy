// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import {
  ArchivedHistoryBanner,
  archivedHistoryActive,
  useArchivedInPlaceHistory,
} from '../ArchivedHistoryBanner';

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

it('only treats an archived session as read-only history when the view witnessed it active', () => {
  expect(archivedHistoryActive(active, { archivedInPlace: true })).toBe(false);
  expect(archivedHistoryActive(archived, { archivedInPlace: false })).toBe(false);
  expect(archivedHistoryActive(archived, {})).toBe(false);
  expect(archivedHistoryActive(archived, { archivedInPlace: true })).toBe(true);
  expect(archivedHistoryActive(archived, { archivedInPlace: true, readOnly: true })).toBe(false);
  expect(archivedHistoryActive(archived, { archivedInPlace: true, companionLane: true })).toBe(false);
});

it('flips to read-only history when a session is archived while it is being viewed', () => {
  const { result, rerender } = renderHook(
    ({ session }: { session: Pick<Session, 'id' | 'status'> }) => useArchivedInPlaceHistory(session),
    { initialProps: { session: active } },
  );
  expect(result.current).toBe(false);
  rerender({ session: archived });
  expect(result.current).toBe(true);
  rerender({ session: active });
  expect(result.current).toBe(false);
});

it('keeps an archived session resumable when it is opened already archived', () => {
  const { result } = renderHook(() => useArchivedInPlaceHistory(archived));
  expect(result.current).toBe(false);
});

it('drops the in-place history state when the view switches to another session', () => {
  const { result, rerender } = renderHook(
    ({ session }: { session: Pick<Session, 'id' | 'status'> }) => useArchivedInPlaceHistory(session),
    { initialProps: { session: active } },
  );
  rerender({ session: archived });
  expect(result.current).toBe(true);
  rerender({ session: { id: 'other', status: 'archived' } as Session });
  expect(result.current).toBe(false);
});

it('explains the archived state and restores the session from the same page', async () => {
  render(<ArchivedHistoryBanner session={archived} />);
  expect(screen.getByText('ccAgent.archivedHistory.title')).toBeTruthy();
  expect(screen.getByText('ccAgent.archivedHistory.description')).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByText('ccAgent.archivedHistory.restore'));
  });
  await waitFor(() => expect(unarchiveSession).toHaveBeenCalledWith('task'));
});

it('keeps the explanation without a restore action when the task cannot be restored from here', () => {
  render(<ArchivedHistoryBanner session={archived} restorable={false} />);
  expect(screen.getByText('ccAgent.archivedHistory.title')).toBeTruthy();
  expect(screen.queryByText('ccAgent.archivedHistory.restore')).toBeNull();
});
