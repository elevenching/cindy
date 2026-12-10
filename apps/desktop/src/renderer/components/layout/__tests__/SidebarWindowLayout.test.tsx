// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  selection: undefined as ((id: string | null) => void) | undefined,
  visibility: undefined as ((value: { visible: boolean }) => void) | undefined,
  onShellUnmount: undefined as (() => void) | undefined,
  shortcuts: new Map<string, () => boolean>(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/right-sidebar/RightSidebarShell', () => ({ RightSidebarShell: (props: { onActiveTabChange?: typeof h.selection }) => {
  h.selection = props.onActiveTabChange;
  useEffect(() => () => { h.onShellUnmount?.(); }, []);
  return <div>Plugin page</div>;
} }));
vi.mock('@/features/right-sidebar/globalTabs', () => ({
  getGlobalTabs: () => [
    { id: 'legacy-panel', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'panel' } },
    { id: 'legacy-main', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'main' } },
    { id: 'g_plugin_view_board', kind: 'plugin-view', state: { instanceId: 'board', resourceViewId: 'board' } },
  ],
  useGlobalTabs: () => [
    { id: 'legacy-panel', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'panel' } },
  ],
  findGlobalTab: () => undefined,
  isGlobalTabId: () => false,
  requestRevealSessionTab: vi.fn(),
}));
vi.mock('@/features/device-link/useDeviceLinkRemoteProjects', () => ({ useDeviceLinkRemoteProjects() {} }));
vi.mock('@/cindy-brain/ghostPanels', () => ({ ensureGhostPanelsRegistered() {}, useGhostPanelsSync() {} }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { initGlobalListeners() {} } }));
vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcut: (name: string, handler: () => boolean) => { h.shortcuts.set(name, handler); },
}));
vi.mock('@/hooks/useCloseWindowShortcut', () => ({ useCloseShortcutShellOwner() {} }));
vi.mock('@/hooks/useLocale', () => ({ useLocale: () => ({ setDisplayLocale() {} }) }));
vi.mock('@/components/ui/toast', () => ({ ToastContainer: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/cindy-brain/GhostMediaLightboxHost', () => ({ GhostMediaLightboxHost: () => null }));
vi.mock('@/features/right-sidebar/lib/executeSidebarCommand', () => ({ executeSidebarCommand: vi.fn() }));
import { SidebarTabWindowLayout } from '../SidebarTabWindowLayout';
import { SidebarWindowLayout } from '../SidebarWindowLayout';
import { getBucket, importTabSnapshot } from '@/features/right-sidebar/store';
import type { SecondaryWindowYieldRightSidebarPayload } from '../../../../shared/secondaryWindow';

afterEach(cleanup);
it('shows a global named page without a task, does not bypass placeholder for dispatched-task ids, and closes active session dispatched tabs on Cmd+W', async () => {
  const subscribe = () => () => {};
  let onContextChanged: ((ctx: { sessionId: string | null; workdir: string | null; remoteHostId: string | null; available: boolean }) => void) | undefined;
  const closeWindow = vi.fn(async () => undefined);
  window.electronAPI = { platform: 'darwin', rightSidebarWindow: {
    getContext: async () => null,
    onContextChanged: (listener: typeof onContextChanged) => { onContextChanged = listener; return () => {}; },
    onTabHandoff: subscribe,
    rendererReady: async () => {}, presentationReady: async () => {}, onCommand: subscribe,
    close: closeWindow,
    onVisibilityChanged: (listener: typeof h.visibility) => { h.visibility = listener; return () => {}; },
  } } as unknown as Window['electronAPI'];
  render(<SidebarWindowLayout />);
  await act(async () => { h.visibility?.({ visible: true }); });
  expect(screen.queryByText('rightSidebar.window.followPlaceholder')).not.toBeNull();
  for (const id of ['legacy-main', 'legacy-panel', 'dispatch']) {
    await act(async () => { h.selection?.(id); });
    expect(screen.queryByText('rightSidebar.window.followPlaceholder')).not.toBeNull();
  }
  await act(async () => { h.selection?.('g_plugin_view_board'); });
  expect(screen.queryByText('rightSidebar.window.followPlaceholder')).toBeNull();
  await act(async () => { h.visibility?.({ visible: false }); });
  expect(screen.queryByText('rightSidebar.window.followPlaceholder')).not.toBeNull();
  await act(async () => { h.visibility?.({ visible: true }); });
  expect(screen.queryByText('rightSidebar.window.followPlaceholder')).toBeNull();
  await act(async () => { h.selection?.(null); });
  expect(screen.queryByText('rightSidebar.window.followPlaceholder')).not.toBeNull();

  const snapshot = {
    sessionId: 'partner-a',
    tabs: [
      { id: 'disp-1', kind: 'dispatched-task', state: { sessionId: 'exec-1', deviceId: null } },
      { id: 'files-1', kind: 'file-browser', state: null },
    ],
    activeTabId: 'files-1',
    persistable: false as const,
  };
  importTabSnapshot(snapshot);
  await act(async () => {
    onContextChanged?.({ sessionId: 'partner-a', workdir: '/repo', remoteHostId: null, available: true });
    h.selection?.('legacy-panel');
  });
  h.shortcuts.get('close-tab-or-window')?.();
  expect(closeWindow).toHaveBeenCalledOnce();
  expect(getBucket('partner-a').tabs.map((tab) => tab.id)).toEqual(['disp-1', 'files-1']);

  await act(async () => { h.selection?.('disp-1'); });
  await act(async () => {
    h.shortcuts.get('close-tab-or-window')?.();
    await Promise.resolve();
  });
  expect(getBucket('partner-a').tabs.map((tab) => tab.id)).toEqual(['files-1']);
});

it('answers a task-window yield with the detached renderer’s own tab snapshot', async () => {
  const subscribe = () => () => {};
  const snapshot = {
    sessionId: 'remote-detached',
    tabs: [{ id: 'remote-tab', kind: 'web-browser', state: { url: 'https://example.com' } }],
    activeTabId: 'remote-tab',
    persistable: false as const,
  };
  importTabSnapshot(snapshot);
  let requestYield: ((payload: SecondaryWindowYieldRightSidebarPayload) => void) | undefined;
  const handoffToSecondaryWindow = vi.fn(async () => true);
  window.electronAPI = {
    platform: 'darwin',
    rightSidebarWindow: {
      getContext: async () => null,
      onContextChanged: subscribe,
      onTabHandoff: subscribe,
      onYieldToSecondaryWindow: (listener: typeof requestYield) => {
        requestYield = listener;
        return () => {};
      },
      handoffToSecondaryWindow,
      rendererReady: async () => {},
      presentationReady: async () => {},
      onCommand: subscribe,
      onVisibilityChanged: subscribe,
    },
  } as unknown as Window['electronAPI'];

  await act(async () => { render(<SidebarWindowLayout />); });
  requestYield?.({ sessionId: snapshot.sessionId, targetWindowId: 12 });

  expect(handoffToSecondaryWindow).toHaveBeenCalledExactlyOnceWith({
    sessionId: snapshot.sessionId,
    targetWindowId: 12,
    reveal: true,
    snapshot,
  });
});

it('unmounts SidebarTabWindowLayout shell before replying teardown-done', async () => {
  const order: string[] = [];
  h.onShellUnmount = () => order.push('shell-unmounted');
  let triggerTeardown: (() => void) | undefined;
  const subscribe = () => () => {};
  const teardownDone = vi.fn(async () => {
    order.push('teardown-done');
  });
  window.electronAPI = {
    platform: 'darwin',
    sidebarTabWindow: {
      getState: async () => ({}),
      onStateChanged: subscribe,
      focus: async () => {},
      closeForTab: async () => {},
      getAssignment: async () => ({
        windowId: 'w1',
        sessionId: null,
        tabs: [{ tabId: 'legacy-panel', sessionId: null }],
        context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
        handoff: null,
      }),
      onAssigned: subscribe,
      rendererReady: async () => {},
      presentationReady: async () => {},
      mergeBack: async () => {},
      adoptTab: async () => true,
      onCloseRequested: subscribe,
      onTeardown: (cb: () => void) => {
        triggerTeardown = cb;
        return () => {};
      },
      teardownDone,
      onVisibilityChanged: subscribe,
      onLocaleChanged: subscribe,
    },
  } as unknown as Window['electronAPI'];

  try {
    await act(async () => {
      render(<SidebarTabWindowLayout />);
    });
    expect(screen.queryByText('Plugin page')).not.toBeNull();
    expect(teardownDone).not.toHaveBeenCalled();

    await act(async () => {
      triggerTeardown?.();
    });
    expect(screen.queryByText('Plugin page')).toBeNull();
    expect(teardownDone).toHaveBeenCalledOnce();
    expect(order).toEqual(['shell-unmounted', 'teardown-done']);
  } finally {
    h.onShellUnmount = undefined;
  }
});
