// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listFileOpeners: vi.fn(async () => []),
  translate: (key: string, opts?: { count?: number; role?: string }) =>
    opts?.count !== undefined ? `${key}:${opts.count}` : opts?.role ? `${key}:${opts.role}` : key,
  openExternal: vi.fn(async () => ({ success: true })),
  openPath: vi.fn(async () => ({ success: true })),
  writeText: vi.fn(async () => undefined),
  sidebar: vi.fn(async () => undefined),
  openSessionInNewWindow: vi.fn(async () => undefined),
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ i18n: { language: 'en' }, t: mocks.translate }),
}));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({
  openUrlInSidebarBrowser: mocks.sidebar,
  pathToFileUrl: (path: string) => `file://${path}`,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../useForkAtMessage', () => ({
  useForkAtMessage: () => async () => {},
  textToTiptapDoc: () => null,
}));
vi.mock('../useDeleteMessage', () => ({ useDeleteMessage: () => async () => {} }));

import { Tooltip } from '@/components/ui/tooltip';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import { openBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { openWorkbenchTab, takeWorkbenchNavigation } from '@/cindy-brain/workbenchTaskNavigation';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { AssistantMessage } from '../AssistantMessage';
import { BotStartedTasksFooter } from '../BotStartedTasks';
import { RightSidebarHostProvider, type RightSidebarHostBridge } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { UserMessageImageLink } from '../UserMessageImageLink';
import { UserMessage } from '../UserMessage';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { MemoryRouter, useLocation } from 'react-router-dom';
import {
  __resetGlobalTabsForTest,
  getGlobalTabs,
} from '@/features/right-sidebar/globalTabs';
import { __resetTabGroupsForTest, getGroupActiveTabId } from '@/features/right-sidebar/tabGroups';
import { _resetSidebarCommandsForTests, onRequestRightSidebarVisibility } from '@/features/right-sidebar/lib/sidebarCommands';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { toMessageAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { _resetLinkOpenPreferenceForTests } from '@/hooks/useLinkOpenPreference';
import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ensureBotProfilesLoaded } from '@/features/bots/botStore';
import { __testing as botFollowScopesTesting } from '@/features/bots/botFollowScopes';
import { sessionsStore } from '@/lib/sessionsStore';
import { resetLocalSessionReadFlightForTests } from '@/lib/localSessionReadFlight';
import { toast } from '@/lib/toast';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  _resetLinkOpenPreferenceForTests();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openExternal: mocks.openExternal,
      openPath: mocks.openPath,
      listFileOpeners: mocks.listFileOpeners,
    },
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('retains line breaks and different paragraph gaps in human group prose', () => {
  const { container } = render(<MarkdownRenderer workingDir="" allowPrivilegedLinks={false}
    preserveGroupMessageLines content={'一、甲\n二、乙 docs/report.md\n见附件\n\n三、丙\n\n\n**四、丁**\n\n- docs/a.md\n  docs/b.md\n  - nested'} />);
  expect(container.querySelector('li')?.querySelectorAll('br')).toHaveLength(1);
  const paragraphs = container.querySelectorAll('p');
  expect(paragraphs[0].querySelectorAll('br')).toHaveLength(2);
  expect(paragraphs[0].lastChild?.textContent).toBe('见附件');
  expect(paragraphs[1].style.marginTop).toBe('1lh');
  expect(paragraphs[2].style.marginTop).toBe('2lh');
  expect(paragraphs[2].querySelector('strong')?.textContent).toBe('四、丁');
});

describe('message link entry points', () => {
  it('opens a saved workbench message by its title without exposing the URL', async () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    const reference = 'buildr-workbench://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/5f0ef016-d569-4dbf-b5aa-c4655e512979';
    const href = 'http://127.0.0.1:48300/development-workbench?focus=' + encodeURIComponent(reference);
    render(<MemoryRouter><UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
      content={'[退款核对 @finance/user](' + href + ')'} workingDir="/workspace" sessionId="task" /></MemoryRouter>,
    { wrapper: Tooltip.Provider });
    const link = screen.getByRole('link', { name: '退款核对 @finance/user' });
    expect(link.getAttribute('href')).toBe(href);
    expect(screen.queryByText(href)).toBeNull();
    fireEvent.click(link, { shiftKey: true });
    await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(href));
  });

  it('opens and reuses the approved Buildr tab for a Bot task link and saved reference', async () => {
    const sessionId = 'local-bot-workbench';
    const origin = 'http://127.0.0.1:4458';
    const task = '5f0ef016-d569-4dbf-b5aa-c4655e512979';
    const reference = 'buildr-workbench://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/' + task;
    const instanceId = '_ns__local__buildr-workspace';
    const page = { workspaceId: null, url: origin + '/development-workbench', guestKey: 'bot:cindy' };
    const resolveWorkspaceWeb = vi.fn(async () => page);
    const ghost = { instanceKey: instanceId, enabled: true, approval: { state: 'approved', revision: 'r1' },
      manifest: { id: 'buildr-workspace', sessionContext: true, preview: { hosts: ['127.0.0.1'] },
        node: { entry: 'worker.cjs' }, mainView: { html: 'page.html', workspaceWeb: origin } } };
    Object.assign(window.electronAPI, { ghosts: { listSync: () => ({ ghosts: [ghost] }), resolveWorkspaceWeb } });
    __resetInstalledGhostsStoreForTest();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const focusHref = origin + '/development-workbench?focus=' + encodeURIComponent(reference);
    render(<MemoryRouter>
      <MarkdownRenderer currentSessionId={sessionId} workingDir="/workspace"
        content={'[Workbench](' + origin + '/development-workbench?task=' + task + ')'} />
      <UserMessage sessionId={sessionId} workingDir="/workspace" pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        content={'[Saved reference](' + focusHref + ')'} />
    </MemoryRouter>, { wrapper: Tooltip.Provider });
    const link = screen.getByRole('link', { name: 'Workbench' });
    fireEvent.click(link);
    fireEvent.click(link);
    await waitFor(() => expect(resolveWorkspaceWeb).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(getBucket(sessionId).tabs).toHaveLength(1));
    const [tab] = getBucket(sessionId).tabs;
    expect(tab).toMatchObject({ kind: 'plugin-view', state: { view: 'main', instanceId } });
    expect(getBucket(sessionId).activeTabId).toBe(tab.id);
    expect(takeWorkbenchNavigation(instanceId, sessionId, tab.id, 'other-scope', page.url)).toBeNull();
    expect(takeWorkbenchNavigation(instanceId, sessionId, tab.id, page.guestKey, page.url)).toBe(
      origin + '/development-workbench?locate=' + task + '&embed=cindy');
    fireEvent.click(screen.getByRole('link', { name: 'Saved reference' }));
    await waitFor(() => expect(takeWorkbenchNavigation(instanceId, sessionId, tab.id, page.guestKey, page.url)).toBe(
      focusHref + '&embed=cindy'));
    expect(getBucket(sessionId).tabs.map(row => row.id)).toEqual([tab.id]);
    const slow = Promise.withResolvers<typeof page>();
    resolveWorkspaceWeb.mockReturnValueOnce(slow.promise);
    const previous = openWorkbenchTab(sessionId, { origin, path: '/development-workbench?task=' + task });
    const selected = await openBotGlanceTab({ sessionId, bot: { id: 'bot', name: '工作' }, selectedTaskId: task });
    slow.resolve(page);
    await previous;
    expect(getBucket(sessionId).tabs.map(row => row.id)).toEqual([tab.id, selected]);
    expect(getBucket(sessionId).activeTabId).toBe(selected);
    expect(takeWorkbenchNavigation(instanceId, sessionId, tab.id, page.guestKey, page.url)).toBeNull();
    expect(mocks.sidebar).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
    __resetInstalledGhostsStoreForTest();
  });

  it('opens a legacy Buddy decision link on the device that published it', async () => {
    const host = 'buddy-on-other-computer';
    const target = 'dispatched-pending-task';
    const device = 'other-computer';
    remoteProjectsStore.pinSessionOrigin(device, host);
    function CurrentRoute() {
      return <output>{useLocation().pathname}</output>;
    }
    try {
      render(<MemoryRouter initialEntries={['/bots/buddy']}>
        <CurrentRoute />
        <MarkdownRenderer currentSessionId={host} workingDir="" dispatchDecisionNotice
          content={`[Open pending task](cindy://session/${target}?device=local)`} />
      </MemoryRouter>, { wrapper: Tooltip.Provider });
      fireEvent.click(screen.getByRole('button', { name: 'Open pending task' }));
      await waitFor(() => expect(getBucket(host).tabs).toContainEqual(expect.objectContaining({
        kind: 'dispatched-task', state: { sessionId: target, deviceId: device },
      })));
      expect(getGlobalTabs()).toEqual([]);
      expect(screen.getByText('/bots/buddy')).toBeTruthy();
    } finally {
      _resetStore();
      __resetTabGroupsForTest();
      remoteProjectsStore.clear();
      __resetStickySessionOriginForTest();
    }
  });

  it('uses the same preference and Shift override for assistant Markdown URLs', async () => {
    render(
      <MarkdownRenderer
        content="[Preview](http://localhost:3000)"
        currentSessionId="task"
        workingDir="/workspace"
      />,
    );
    const link = screen.getByRole('link', { name: 'Preview' });
    fireEvent.click(link);
    await waitFor(() =>
      expect(mocks.sidebar).toHaveBeenCalledWith('task', 'http://localhost:3000'),
    );
    fireEvent.click(link, { shiftKey: true });
    await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith('http://localhost:3000'));
    expect(mocks.sidebar).toHaveBeenCalledOnce();
  });

  it.each([undefined, 2])('renders Orca history for %s workers without a misleading source link', async count => {
    const body = 'Worker A (worker-1): done\nA full report\nWorker B (worker-2): error\nB full report';
    const automationOrigin = toMessageAutomationOrigin({ kind: 'orca', senderLabel: 'A', senderSessionId: 'worker-1',
      ...(count ? { autoBridge: true, autoBridgeBatchCount: count } : {}) });
    render(<MemoryRouter><UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content={JSON.stringify({ orcaSource: 'worker', content: body })}
      workingDir="/workspace" automationOrigin={automationOrigin} /></MemoryRouter>, { wrapper: Tooltip.Provider });
    const message = document.querySelector('[data-agent-message]') as HTMLElement;
    expect(message.textContent).toContain(count ? `chat.userMessage.agentSender.workers:${count}` : 'A');
    const bodyElement = await waitFor(() => {
      const element = document.querySelector('[data-selection-quote-body]');
      expect(element).toBeTruthy();
      return element as HTMLElement;
    });
    expect(bodyElement.textContent).toContain('A full report');
    expect(bodyElement.textContent).toContain('B full report');
    expect(screen.queryByRole('button', { name: 'chat.userMessage.sessionSent' })).toBeNull();
    if (count) expect(screen.queryByRole('button', { name: 'chat.userMessage.agentSender.openTask' })).toBeNull();
    else expect(screen.getByRole('button', { name: 'chat.userMessage.agentSender.openTask' })).toBeTruthy();
  });

  it('offers Fork but not Rewind on a plugin engine task message', () => {
    const pluginEngineKind = 'acp' as unknown as 'cc';
    render(<MemoryRouter><UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content="continue"
      workingDir="/workspace" sessionId="task" messageClientId="user-2" agentKind={pluginEngineKind} /></MemoryRouter>,
    { wrapper: Tooltip.Provider });
    expect(screen.getByRole('button', { name: 'chat.messageActionBar.fork' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.rewind' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'chat.messageActionBar.rewind' })).toBeNull();
  });

  it('copies assistant URLs from a keyboard menu even without a task context', async () => {
    render(<MarkdownRenderer content="[Website](https://example.com)" workingDir="/workspace" />);
    fireEvent.keyDown(screen.getByRole('link', { name: 'Website' }), {
      key: 'F10',
      shiftKey: true,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyLink' }),
    );
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('https://example.com'));
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('provides a copy menu for in-message heading anchors', async () => {
    render(<MarkdownRenderer content="[Details](#details)" workingDir="/workspace" />);
    fireEvent.contextMenu(screen.getByRole('link', { name: 'Details' }));
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyLink' }),
    );
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('#details'));
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('gives bare user image paths preview, separate-open and path-copy actions', async () => {
    const preview = vi.fn();
    render(<UserMessageImageLink path="/images/example.png" onOpen={preview} />);
    const link = screen.getByRole('button', { name: '/images/example.png' });
    fireEvent.click(link);
    expect(preview).toHaveBeenCalledOnce();
    fireEvent.click(link, { shiftKey: true });
    await waitFor(() => expect(mocks.openPath).toHaveBeenCalledWith('/images/example.png'));
    expect(mocks.listFileOpeners).not.toHaveBeenCalled();
    fireEvent.keyDown(link, { key: 'ContextMenu' });
    const copyPath = await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyFilePath' });
    expect(mocks.listFileOpeners).toHaveBeenCalledExactlyOnceWith('/images/example.png');
    expect(screen.queryByRole('menuitem', { name: 'chat.media.openWithPlugin' })).toBeNull();
    fireEvent.click(copyPath);
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('/images/example.png'));
  });
});

describe('session deep link dispatch routing', () => {
  function RouteProbe() {
    const location = useLocation();
    const state = location.state as { searchJump?: unknown } | null;
    return (
      <>
        <output data-testid="route-path">{location.pathname}</output>
        <output data-testid="route-search-jump">{state?.searchJump ? JSON.stringify(state.searchJump) : ''}</output>
      </>
    );
  }

  let ownerSeq = 1;
  const sessionRecords = new Map<string, Record<string, unknown>>();
  const remoteSessionRecords = new Map<string, Record<string, unknown>>();
  let followScopesRows: Array<{ botId: string; sessionIds?: string[]; delegatedSessionIds?: string[] }> = [];

  beforeEach(async () => {
    ownerSeq += 1;
    setDataOwnerGeneration(`dispatch-link-test-${ownerSeq}`, ownerSeq);
    setCurrentAuthDeviceId('this-mac');
    sessionRecords.clear();
    remoteSessionRecords.clear();
    followScopesRows = [];
    sessionRecords.set('dispatched-1', {
      id: 'dispatched-1',
      title: 'Dispatched task',
      status: 'active',
      source: 'desktop',
      createdAt: '2026-12-04T00:00:00Z',
      updatedAt: '2026-12-04T00:00:00Z',
      createdBySession: { kind: 'session', sessionId: 'bot-chat', botId: 'cindy-default' },
    });
    sessionRecords.set('dispatched-scope', {
      id: 'dispatched-scope',
      title: 'Scoped task',
      status: 'active',
      source: 'desktop',
      createdAt: '2026-12-04T00:00:00Z',
      updatedAt: '2026-12-04T00:00:00Z',
    });
    sessionRecords.set('ordinary-1', {
      id: 'ordinary-1',
      title: 'Ordinary task',
      status: 'active',
      source: 'desktop',
      createdAt: '2026-12-04T00:00:00Z',
      updatedAt: '2026-12-04T00:00:00Z',
    });
    followScopesRows = [{ botId: 'cindy-default', delegatedSessionIds: ['dispatched-scope'] }];

    const makeBridge = (detached = false): RightSidebarHostBridge => ({
      isCollapsed: () => false,
      isDetached: () => detached,
      subscribeCollapsed: () => () => {},
      getVisibleTabId: () => null,
      subscribeVisibleTab: () => () => {},
      setAvailable: () => {},
      setSessionId: () => {},
      setWorkdir: () => {},
    });
    void makeBridge;

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openExternal: mocks.openExternal,
        openPath: mocks.openPath,
        getDeviceId: vi.fn(async () => 'this-mac'),
        maker: { openSessionInNewWindow: mocks.openSessionInNewWindow },
        rightSidebarWindow: {
          getState: vi.fn(async () => ({ detached: false, lastOpen: false, open: false })),
          sendCommand: vi.fn(async () => 'attached'),
          onStateChanged: vi.fn(() => () => {}),
        },
        localDb: {
          sessions: {
            list: vi.fn(async () => Array.from(sessionRecords.values())),
            get: vi.fn(async (id: string) => sessionRecords.get(id) ?? { id, title: id, status: 'active' }),
            resolveReferences: vi.fn(async (ids: string[]) => ids.map((sessionId) => ({ sessionId, state: 'missing' }))),
          },
          bots: {
            list: vi.fn(async () => [
              {
                id: 'cindy-default',
                name: 'Cindy',
                status: 'active',
                enabled: true,
                canonicalSessionId: 'bot-chat',
                sessions: [{ id: 'bot-chat', role: 'canonical' }],
              },
              {
                id: 'work-bot',
                name: '工作',
                status: 'active',
                enabled: true,
                canonicalSessionId: 'work-chat',
                sessions: [{ id: 'work-chat', role: 'canonical' }],
              },
            ]),
            workbench: {
              followScopes: vi.fn(async () => followScopesRows),
            },
          },
        },
        deviceLink: {
          invoke: vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
            if (channel === 'local-db:sessions:get') {
              const id = String(args?.[0] ?? '');
              return remoteSessionRecords.get(id) ?? null;
            }
            return null;
          }),
        },
      },
    });
    await act(async () => {
      await ensureBotProfilesLoaded(true);
    });
  });

  afterEach(() => {
    cleanup();
    window.location.hash = '';
    _resetStore();
    __resetGlobalTabsForTest();
    __resetTabGroupsForTest();
    _resetSidebarCommandsForTests();
    sessionsStore.reset();
    botFollowScopesTesting.reset();
    remoteProjectsStore.clear();
    __resetStickySessionOriginForTest();
    setCurrentAuthDeviceId(null);
    resetLocalSessionReadFlightForTests();
    dataOwnerTesting.reset();
  });

  it.each([
    {
      name: 'plain session deep link in buddy chat when already on the buddy route',
      href: 'cindy://session/dispatched-1',
      initialPath: '/bots/cindy-default/session/bot-chat',
      expectedRoute: '/bots/cindy-default/session/bot-chat',
      expectedTaskId: 'dispatched-1',
      clearAuthDeviceSnapshot: false,
    },
    {
      name: 'explicit local-device link via followScopes when currently on another route',
      href: 'cindy://session/dispatched-scope?device=this-mac',
      initialPath: '/cc-agent/other-task',
      expectedRoute: '/bots/cindy-default/session/bot-chat',
      expectedTaskId: 'dispatched-scope',
      clearAuthDeviceSnapshot: true,
    },
  ])('opens partner bot-glance tab in Bot right sidebar for $name', async ({ href, initialPath, expectedRoute, expectedTaskId, clearAuthDeviceSnapshot }) => {
    if (clearAuthDeviceSnapshot) setCurrentAuthDeviceId(null);
    window.location.hash = `#${initialPath}`;
    render(
      <MemoryRouter initialEntries={[initialPath]}>
        <RouteProbe />
        <MarkdownRenderer
          currentSessionId="bot-chat"
          workingDir="/workspace"
          content={`请查看 [查看任务](${href})`}
        />
      </MemoryRouter>,
      { wrapper: Tooltip.Provider },
    );

    fireEvent.click(screen.getByRole('button', { name: '查看任务' }));
    await waitFor(() =>
      expect(getBucket('bot-chat').tabs).toContainEqual(
        expect.objectContaining({
          kind: 'bot-glance',
          state: expect.objectContaining({
            botId: 'cindy-default',
            botName: 'Cindy',
            activeSubTab: 'overview',
            selectedTaskId: expectedTaskId,
            selectedTaskDeviceId: null,
          }),
        }),
      ),
    );
    const glanceTab = getBucket('bot-chat').tabs.find((tab) => tab.kind === 'bot-glance')!;
    expect(getBucket('bot-chat').tabs.filter((tab) => tab.kind === 'dispatched-task')).toEqual([]);
    expect(getGlobalTabs()).toEqual([]);
    expect(getGroupActiveTabId('right', 'bot-chat')).toBe(glanceTab.id);
    await waitFor(() => expect(screen.getByTestId('route-path').textContent).toBe(expectedRoute));
    expect(mocks.openSessionInNewWindow).not.toHaveBeenCalled();
  });

  it('unifies reply-body execution links and message-footer entries into the partner bot-glance tab without duplicate tabs, preserves partner isolation, and falls back in detached mode', async () => {
    const execCindyId = '28b12f79-b799-58c8-a97c-e5e5b42c132b';
    const execWorkId = 'work-exec-99';
    sessionRecords.set(execCindyId, {
      id: execCindyId,
      title: '对照官方 Cindy 与本机的执行会话交接内容',
      status: 'active',
      source: 'desktop',
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
      createdBySession: { kind: 'session', sessionId: 'bot-chat', botId: 'cindy-default' },
    });
    sessionRecords.set(execWorkId, {
      id: execWorkId,
      title: '工作伙伴执行任务',
      status: 'active',
      source: 'desktop',
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
      createdBySession: { kind: 'session', sessionId: 'work-chat', botId: 'work-bot' },
    });

    const visibilityCalls: Array<{ sessionId?: string }> = [];
    const offVisibility = onRequestRightSidebarVisibility((_vis, opts) => {
      visibilityCalls.push({ sessionId: opts.sessionId });
    });
    const makeAttachedBridge = (detached = false): RightSidebarHostBridge => ({
      isCollapsed: () => false,
      isDetached: () => detached,
      subscribeCollapsed: () => () => {},
      getVisibleTabId: () => null,
      subscribeVisibleTab: () => () => {},
      setAvailable: () => {},
      setSessionId: () => {},
      setWorkdir: () => {},
    });

    try {
      window.location.hash = '#/bots/cindy-default/session/bot-chat';
      const { rerender } = render(
        <MemoryRouter initialEntries={['/bots/cindy-default/session/bot-chat']}>
          <RightSidebarHostProvider value={makeAttachedBridge(false)}>
            <RouteProbe />
            <MarkdownRenderer
              currentSessionId="bot-chat"
              workingDir="/workspace"
              content={`参见 [对照官方 Cindy 与本机的执行会话交接内容](cindy://session/${execCindyId})`}
            />
            <BotStartedTasksFooter
              hostSessionId="bot-chat"
              tasks={[{ sessionId: execCindyId, title: '对照官方 Cindy 与本机的执行会话交接内容', created: true }]}
            />
            <MarkdownRenderer
              currentSessionId="work-chat"
              workingDir="/workspace"
              content={`工作任务 [工作伙伴执行任务](cindy://session/${execWorkId})`}
            />
          </RightSidebarHostProvider>
        </MemoryRouter>,
        { wrapper: Tooltip.Provider },
      );

      const chips = screen.getAllByRole('button', { name: '对照官方 Cindy 与本机的执行会话交接内容' });
      expect(chips).toHaveLength(2);
      const [bodyLinkButton, footerTaskButton] = chips;

      fireEvent.click(bodyLinkButton);
      await waitFor(() => expect(getBucket('bot-chat').tabs).toHaveLength(1));
      const firstTabId = getBucket('bot-chat').tabs[0].id;
      expect(getBucket('bot-chat').tabs[0]).toMatchObject({
        id: firstTabId,
        kind: 'bot-glance',
        state: expect.objectContaining({
          botId: 'cindy-default',
          botName: 'Cindy',
          activeSubTab: 'overview',
          selectedTaskId: execCindyId,
          selectedTaskDeviceId: null,
        }),
      });
      expect(getGroupActiveTabId('right', 'bot-chat')).toBe(firstTabId);
      expect(getGlobalTabs()).toEqual([]);

      fireEvent.click(footerTaskButton);
      await waitFor(() => expect(visibilityCalls.length).toBeGreaterThanOrEqual(2));
      expect(getBucket('bot-chat').tabs).toHaveLength(1);
      expect(getBucket('bot-chat').tabs[0].id).toBe(firstTabId);
      expect(getBucket('bot-chat').tabs[0].state).toMatchObject({
        botName: 'Cindy',
        selectedTaskId: execCindyId,
      });

      const visibilityCallsBeforeThirdClick = visibilityCalls.length;
      fireEvent.click(bodyLinkButton);
      await waitFor(() =>
        expect(visibilityCalls.length).toBeGreaterThan(visibilityCallsBeforeThirdClick),
      );
      expect(getBucket('bot-chat').tabs).toHaveLength(1);
      expect(getBucket('work-chat').tabs).toEqual([]);

      fireEvent.click(screen.getByRole('button', { name: '工作伙伴执行任务' }));
      await waitFor(() => expect(getBucket('work-chat').tabs).toHaveLength(1));
      expect(getBucket('work-chat').tabs[0]).toMatchObject({
        kind: 'bot-glance',
        state: expect.objectContaining({
          botId: 'work-bot',
          botName: '工作',
          selectedTaskId: execWorkId,
        }),
      });
      expect(getBucket('bot-chat').tabs).toHaveLength(1);

      window.location.hash = '#/bots/cindy-default/session/bot-chat';
      rerender(
        <MemoryRouter initialEntries={['/bots/cindy-default/session/bot-chat']}>
          <RightSidebarHostProvider value={makeAttachedBridge(true)}>
            <RouteProbe />
            <MarkdownRenderer
              currentSessionId="bot-chat"
              workingDir="/workspace"
              content={`参见 [对照官方 Cindy 与本机的执行会话交接内容](cindy://session/${execCindyId})`}
            />
          </RightSidebarHostProvider>
        </MemoryRouter>,
      );

      fireEvent.click(screen.getByRole('button', { name: '对照官方 Cindy 与本机的执行会话交接内容' }));
      await waitFor(() =>
        expect(getBucket('bot-chat').tabs).toContainEqual(
          expect.objectContaining({
            kind: 'dispatched-task',
            state: { sessionId: execCindyId, deviceId: null },
          }),
        ),
      );
      expect(getBucket('work-chat').tabs.filter((tab) => tab.kind === 'dispatched-task')).toEqual([]);
      expect(getGlobalTabs()).toEqual([]);
    } finally {
      offVisibility();
    }
  });

  it('opens an unmirrored remote dispatched task in Bot right sidebar after confirming remote origin', async () => {
    remoteSessionRecords.set('remote-unmirrored', {
      id: 'remote-unmirrored',
      title: 'Remote dispatched task',
      status: 'active',
      createdBySession: { kind: 'session', sessionId: 'remote-bot-chat', botId: 'remote-bot-1', deviceId: 'remote-mac' },
    });
    window.location.hash = '#/bots/cindy-default/session/bot-chat';
    render(
      <MemoryRouter initialEntries={['/bots/cindy-default/session/bot-chat']}>
        <RouteProbe />
        <MarkdownRenderer
          currentSessionId="bot-chat"
          workingDir="/workspace"
          content="[远程派发](cindy://session/remote-unmirrored?device=remote-mac)"
        />
      </MemoryRouter>,
      { wrapper: Tooltip.Provider },
    );

    fireEvent.click(screen.getByRole('button', { name: '远程派发' }));
    await waitFor(() =>
      expect(getBucket('bot-chat').tabs).toContainEqual(
        expect.objectContaining({
          kind: 'dispatched-task',
          state: { sessionId: 'remote-unmirrored', deviceId: 'remote-mac' },
        }),
      ),
    );
    expect(getGlobalTabs()).toEqual([]);
    expect(screen.getByTestId('route-path').textContent).toBe('/bots/cindy-default/session/bot-chat');
  });

  it('keeps ordinary non-dispatched session links on the main task route', async () => {
    window.location.hash = '#/bots/cindy-default/session/bot-chat';
    render(
      <MemoryRouter initialEntries={['/bots/cindy-default/session/bot-chat']}>
        <RouteProbe />
        <MarkdownRenderer
          currentSessionId="bot-chat"
          workingDir="/workspace"
          content="[普通会话](cindy://session/ordinary-1)"
        />
      </MemoryRouter>,
      { wrapper: Tooltip.Provider },
    );

    fireEvent.click(screen.getByRole('button', { name: '普通会话' }));
    await waitFor(() => expect(screen.getByTestId('route-path').textContent).toBe('/cc-agent/ordinary-1'));
    expect(getGlobalTabs()).toEqual([]);
  });

  it('keeps message-anchored links to a dispatched task on the main route with searchJump state', async () => {
    window.location.hash = '#/bots/cindy-default/session/bot-chat';
    render(
      <MemoryRouter initialEntries={['/bots/cindy-default/session/bot-chat']}>
        <RouteProbe />
        <MarkdownRenderer
          currentSessionId="bot-chat"
          workingDir="/workspace"
          content="[定位消息](cindy://session/dispatched-1?message=msg-9)"
        />
      </MemoryRouter>,
      { wrapper: Tooltip.Provider },
    );

    fireEvent.click(screen.getByRole('button', { name: '定位消息' }));
    await waitFor(() => expect(screen.getByTestId('route-path').textContent).toBe('/cc-agent/dispatched-1'));
    expect(screen.getByTestId('route-search-jump').textContent).toContain('"messageClientId":"msg-9"');
    expect(getGlobalTabs()).toEqual([]);
  });

  it('opens dispatched session links in a new window for Shift+click, middle-click, context menu, and sidebar-embedded mode', async () => {
    window.location.hash = '#/bots/cindy-default/session/bot-chat';
    const { rerender } = render(
      <MemoryRouter initialEntries={['/bots/cindy-default/session/bot-chat']}>
        <RouteProbe />
        <MarkdownRenderer
          currentSessionId="bot-chat"
          workingDir="/workspace"
          content="[派发任务](cindy://session/dispatched-1)"
        />
      </MemoryRouter>,
      { wrapper: Tooltip.Provider },
    );

    const chip = screen.getByRole('button', { name: '派发任务' });
    fireEvent.click(chip, { shiftKey: true });
    await waitFor(() => expect(mocks.openSessionInNewWindow).toHaveBeenCalledWith('dispatched-1', undefined, null));

    fireEvent(chip, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    await waitFor(() => expect(mocks.openSessionInNewWindow).toHaveBeenCalledTimes(2));

    fireEvent.contextMenu(chip, { clientX: 16, clientY: 24 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' }));
    await waitFor(() => expect(mocks.openSessionInNewWindow).toHaveBeenCalledTimes(3));

    rerender(
      <MemoryRouter initialEntries={['/bots/cindy-default/session/bot-chat']}>
        <RouteProbe />
        <SessionNavigationModeProvider mode="sidebar-embedded">
          <MarkdownRenderer
            currentSessionId="bot-chat"
            workingDir="/workspace"
            content="[派发任务](cindy://session/dispatched-1)"
          />
        </SessionNavigationModeProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: '派发任务' }));
    await waitFor(() => expect(mocks.openSessionInNewWindow).toHaveBeenCalledTimes(4));
    expect(getGlobalTabs()).toEqual([]);
    expect(screen.getByTestId('route-path').textContent).toBe('/bots/cindy-default/session/bot-chat');
  });

  it('resolves legacy ?device=local links inside missing-receipt AssistantMessage notices on remote hosts', async () => {
    const host = 'remote-buddy-host';
    const target = 'remote-missing-receipt-task';
    const device = 'other-computer';
    remoteProjectsStore.pinSessionOrigin(device, host);
    window.location.hash = '#/bots/remote/other-computer/cindy/session/' + host;

    render(
      <MemoryRouter initialEntries={[`/bots/remote/${device}/cindy/session/${host}`]}>
        <RouteProbe />
        <AssistantMessage
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          currentSessionId={host}
          messageClientId="buddy-activity:missing-receipt:act-1"
          workingDir=""
          content={`**任务** 已结束，结果仍待核实。[打开任务](cindy://session/${target}?device=local)`}
        />
      </MemoryRouter>,
      { wrapper: Tooltip.Provider },
    );

    fireEvent.click(screen.getByRole('button', { name: '打开任务' }));
    await waitFor(() =>
      expect(getBucket(host).tabs).toContainEqual(
        expect.objectContaining({
          kind: 'dispatched-task',
          state: { sessionId: target, deviceId: device },
        }),
      ),
    );
    expect(getGlobalTabs()).toEqual([]);
    expect(screen.getByTestId('route-path').textContent).toBe(`/bots/remote/${device}/cindy/session/${host}`);
  });

  it('rejects conflicting local origin before opening a dispatched task tab', async () => {
    remoteProjectsStore.pinSessionOrigin('mac-a', 'conflict-1');
    window.location.hash = '#/bots/cindy-default/session/bot-chat';

    render(
      <MemoryRouter initialEntries={['/bots/cindy-default/session/bot-chat']}>
        <RouteProbe />
        <MarkdownRenderer
          currentSessionId="bot-chat"
          workingDir="/workspace"
          content="[冲突会话](cindy://session/conflict-1?device=local)"
        />
      </MemoryRouter>,
      { wrapper: Tooltip.Provider },
    );

    fireEvent.click(screen.getByRole('button', { name: '冲突会话' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('chat.markdownRenderer.openLinkFailed'));
    expect(getGlobalTabs()).toEqual([]);
    expect(screen.getByTestId('route-path').textContent).toBe('/bots/cindy-default/session/bot-chat');
  });
});
