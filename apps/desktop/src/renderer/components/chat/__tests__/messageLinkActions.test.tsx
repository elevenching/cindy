// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(async () => ({ success: true })),
  openPath: vi.fn(async () => ({ success: true })),
  writeText: vi.fn(async () => undefined),
  sidebar: vi.fn(async () => undefined),
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string, opts?: { count?: number; role?: string }) =>
    opts?.count !== undefined ? `${key}:${opts.count}` : opts?.role ? `${key}:${opts.role}` : key }),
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
import { getBucket } from '@/features/right-sidebar/store';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import { takeWorkbenchNavigation } from '@/cindy-brain/workbenchTaskNavigation';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { UserMessageImageLink } from '../UserMessageImageLink';
import { UserMessage } from '../UserMessage';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { getGlobalTabs, removeGlobalTab } from '@/features/right-sidebar/globalTabs';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { toMessageAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { _resetLinkOpenPreferenceForTests } from '@/hooks/useLinkOpenPreference';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  _resetLinkOpenPreferenceForTests();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { openExternal: mocks.openExternal, openPath: mocks.openPath },
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// #14110: the composer tests mock Markdown. Exercise the final DOM, including inline formatting.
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
  // Unit, sent UserMessage path: Markdown titles with @mentions used to split
  // before URL detection, exposing the raw private workbench destination.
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

  // Unit: a double-click on a Bot's ordinary Markdown task link used to create
  // browser tabs. Check the real sidebar bucket, instance and guest destination.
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
    expect(mocks.sidebar).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
    __resetInstalledGhostsStoreForTest();
  });

  // Unit: an older Buddy decision used device=local on its publishing peer.
  // A click from the host chat must open the original remote task tab and keep
  // that chat selected. General message-link tests don't cover this host scope.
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
      await waitFor(() => expect(getGlobalTabs()).toContainEqual(expect.objectContaining({
        kind: 'dispatched-task', state: { sessionId: target, deviceId: device },
      })));
      expect(screen.getByText('/bots/buddy')).toBeTruthy();
    } finally {
      for (const tab of getGlobalTabs()) if (tab.kind === 'dispatched-task') removeGlobalTab(tab.id);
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

  // 回归：带首个 Worker 身份的合批必须显示数量并保留全部正文（unit）。
  it.each([undefined, 2])('renders Orca history for %s workers without a misleading source link', async count => {
    const body = 'Worker A (worker-1): done\nA full report\nWorker B (worker-2): error\nB full report';
    const automationOrigin = toMessageAutomationOrigin({ kind: 'orca', senderLabel: 'A', senderSessionId: 'worker-1',
      ...(count ? { autoBridge: true, autoBridgeBatchCount: count } : {}) });
    render(<MemoryRouter><UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content={JSON.stringify({ orcaSource: 'worker', content: body })}
      workingDir="/workspace" automationOrigin={automationOrigin} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: count
      ? `chat.userMessage.orcaFromWorkerBatch:${count}` : 'chat.userMessage.orcaFromWorkerNamed:A' }));
    // 正文现在走聊天 Markdown 渲染：仍要保住合并后的完整正文，而不是只剩首条摘要。
    const bodyElement = await waitFor(() => {
      const element = document.querySelector('[data-selection-quote-body]');
      expect(element).toBeTruthy();
      return element as HTMLElement;
    });
    expect(bodyElement.textContent).toContain('A full report');
    expect(bodyElement.textContent).toContain('B full report');
    if (count) expect(screen.queryByRole('button', { name: 'chat.userMessage.sessionSent' })).toBeNull();
    else expect(screen.getByRole('button', { name: 'chat.userMessage.sessionSent' })).toBeTruthy();
  });

  // Unit, docs/plans/acp-plugin-bridge.md「分叉、侧聊与起名」: plugin engine tasks fork from Cindy's
  // record, so the message keeps its Fork action; rewind still needs the agent's own history and stays
  // hidden. Before, both actions were hidden for every plugin engine task (agentKind 'acp').
  it('offers Fork but not Rewind on a plugin engine task message', () => {
    // Renderer Session types list the built-in kinds only; a plugin engine task's 'acp' arrives as a
    // runtime value through session.agentKind (docs/plans/acp-plugin-bridge.md「硬约束」).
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
    fireEvent.keyDown(link, { key: 'ContextMenu' });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyFilePath' }),
    );
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('/images/example.png'));
  });
});
