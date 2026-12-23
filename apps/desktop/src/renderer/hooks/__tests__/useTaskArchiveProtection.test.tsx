// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useTaskArchiveProtection } from '../useTaskArchiveProtection';

const drafts = vi.hoisted(() => vi.fn<() => string[]>());
vi.mock('@/lib/composerDraftStore', () => ({ getComposerDraftSessionIds: drafts, subscribeAllDraftPresence: () => () => {} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: {} }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('retries a failed window report with fresh drafts and cancels retries on owner change', async () => {
  vi.useFakeTimers();
  const protect = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined)
    .mockRejectedValue(new Error('offline'));
  vi.stubGlobal('electronAPI', { taskManagement: { protect, onArchived: () => () => {} } });
  drafts.mockReturnValue([]);
  const hook = renderHook((owner: string | null) => useTaskArchiveProtection(owner, 1, 'view'), { initialProps: 'a' as string | null });
  drafts.mockReturnValue(['updated']);
  await vi.advanceTimersByTimeAsync(500);
  expect(protect).toHaveBeenLastCalledWith({ ownerId: 'a', ownerGeneration: 1, viewed: ['view'], drafts: ['updated'] });
  hook.rerender('b');
  await vi.advanceTimersByTimeAsync(100);
  hook.rerender(null);
  await vi.runAllTimersAsync();
  expect(protect).toHaveBeenCalledTimes(3);
});

it('bounds reporting retries when the window cannot reach the host', async () => {
  vi.useFakeTimers();
  const protect = vi.fn().mockRejectedValue(new Error('offline'));
  vi.stubGlobal('electronAPI', { taskManagement: { protect, onArchived: () => () => {} } });
  renderHook(() => useTaskArchiveProtection('owner', 2, null));
  await vi.runAllTimersAsync();
  expect(protect).toHaveBeenCalledTimes(4);
});
