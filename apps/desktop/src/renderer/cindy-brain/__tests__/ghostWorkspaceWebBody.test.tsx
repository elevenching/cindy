// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GhostWorkspaceWebBody } from '../GhostWorkspaceWebBody';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// Unit: a retained tab may outlive the local server. Reopening it must check the
// service while keeping the existing guest if the workspace is still the same.
it('checks the service only when the workspace tab is shown and rechecks on reopening', async () => {
  const resolveWorkspaceWeb = vi.fn(async () => ({
    workspaceId: 'workspace-1', url: 'http://127.0.0.1:4458/workspaces/workspace-1',
  }));
  vi.stubGlobal('electronAPI', { ghosts: { resolveWorkspaceWeb } });
  const props = { instanceId: 'buildr-workspace', sessionId: 'session-1', mode: 'sidebar' as const };
  const view = render(<GhostWorkspaceWebBody {...props} visible={false} />);
  expect(resolveWorkspaceWeb).not.toHaveBeenCalled();

  view.rerender(<GhostWorkspaceWebBody {...props} />);
  await waitFor(() => expect(view.container.querySelector('webview')).toBeTruthy());
  const guest = view.container.querySelector('webview');
  expect(resolveWorkspaceWeb).toHaveBeenCalledExactlyOnceWith('buildr-workspace', 'session-1');

  view.rerender(<GhostWorkspaceWebBody {...props} visible={false} />);
  expect(resolveWorkspaceWeb).toHaveBeenCalledTimes(1);
  view.rerender(<GhostWorkspaceWebBody {...props} />);
  await waitFor(() => expect(resolveWorkspaceWeb).toHaveBeenCalledTimes(2));
  expect(view.container.querySelector('webview')).toBe(guest);
});

// 测试价值
// - 生产入口与可观察结果:GhostWorkspaceWebBody；可观察的是伙伴与无工作空间本机对话（包括共用
//   同一非工作空间目录的多个会话）各自挂载独立 <webview> 首页且不误共享 dirResolutions 缓存，
//   切走再切回各自保留导航状态；无 guestKey（禁用目录等 fail-closed）仍显示「无关联的工作区」。
// - Bug / 规则依据:protocol-compatibility/plugin-workspace-web；旧实现把普通对话显示为无关联，
//   且若错误写入 dirResolutions 会导致同普通目录下多个对话串用同一个 Buildr 实例。
// - 现有覆盖缺口:既有单测只覆盖伙伴与单一空目录，未验证同普通目录两会话隔离与无目录对话首页隔离。
// - 最小失败输入:bot-a、dialogue-1（无目录）与共享 /tmp/plain 的 plain-1 / plain-2 交替切换。
// - tier:unit(jsdom)。
it('keeps isolated Buildr home guests per companion and non-workspace session even in the same plain directory', async () => {
  const home = 'http://127.0.0.1:4458/?catalog=1';
  const resolveWorkspaceWeb = vi.fn(async (_id: string, session: string | null) => {
    if (session === 'bot-a-session') return { workspaceId: null, url: home, guestKey: 'bot:alpha' };
    if (session === 'dialogue-1') return { workspaceId: null, url: home, guestKey: 'session:dialogue-1' };
    if (session === 'plain-1') return { workspaceId: null, url: home, guestKey: 'session:plain-1' };
    if (session === 'plain-2') return { workspaceId: null, url: home, guestKey: 'session:plain-2' };
    return { workspaceId: null, url: home };
  });
  vi.stubGlobal('electronAPI', { ghosts: { resolveWorkspaceWeb } });

  const renderProps = (sessionId: string, tabId: string, retainedTabIds: ReadonlySet<string>, directoryKey?: string) => (
    <GhostWorkspaceWebBody
      instanceId="buildr-workspace"
      sessionId={sessionId}
      directoryKey={directoryKey}
      tabId={tabId}
      retainedTabIds={retainedTabIds}
      mode="sidebar"
    />
  );

  const retained = new Set(['tab-bot', 'tab-dialogue', 'tab-plain-1', 'tab-plain-2', 'tab-disabled']);
  const visibleGuest = (container: HTMLElement) => container.querySelector('webview:not([hidden] webview)');

  const view = render(renderProps('bot-a-session', 'tab-bot', retained));
  await waitFor(() => expect(visibleGuest(view.container)?.getAttribute('src')).toBe(home));
  const guestBot = visibleGuest(view.container)!;
  guestBot.setAttribute('src', 'http://127.0.0.1:4458/workspaces/ws-bot/tasks');

  view.rerender(renderProps('dialogue-1', 'tab-dialogue', retained));
  await waitFor(() => expect(visibleGuest(view.container)?.getAttribute('src')).toBe(home));
  const guestDialogue = visibleGuest(view.container)!;
  expect(guestDialogue).not.toBe(guestBot);
  guestDialogue.setAttribute('src', 'http://127.0.0.1:4458/workspaces/ws-dlg/overview');

  view.rerender(renderProps('plain-1', 'tab-plain-1', retained, '/tmp/plain'));
  await waitFor(() => expect(visibleGuest(view.container)?.getAttribute('src')).toBe(home));
  const guestPlain1 = visibleGuest(view.container)!;
  expect(guestPlain1).not.toBe(guestBot);
  expect(guestPlain1).not.toBe(guestDialogue);
  guestPlain1.setAttribute('src', 'http://127.0.0.1:4458/workspaces/ws-p1');

  // Second session in the SAME plain directory must resolve separately and mount its own guest.
  view.rerender(renderProps('plain-2', 'tab-plain-2', retained, '/tmp/plain'));
  await waitFor(() => expect(view.container.querySelectorAll('webview')).toHaveLength(4));
  const guestPlain2 = visibleGuest(view.container)!;
  expect(guestPlain2).not.toBe(guestPlain1);
  expect(guestPlain2.getAttribute('src')).toBe(home);
  guestPlain2.setAttribute('src', 'http://127.0.0.1:4458/workspaces/ws-p2');

  // Fail-closed response (no guestKey, e.g. disabled dir) still renders noWorkspace.
  view.rerender(renderProps('disabled-session', 'tab-disabled', retained, '/tmp/disabled'));
  await waitFor(() => expect(view.getByText('workspaceWeb.noWorkspace')).toBeTruthy());

  // Switching back preserves each independent navigated guest.
  view.rerender(renderProps('plain-1', 'tab-plain-1', retained, '/tmp/plain'));
  expect(visibleGuest(view.container)).toBe(guestPlain1);
  expect(guestPlain1.getAttribute('src')).toBe('http://127.0.0.1:4458/workspaces/ws-p1');

  view.rerender(renderProps('plain-2', 'tab-plain-2', retained, '/tmp/plain'));
  expect(visibleGuest(view.container)).toBe(guestPlain2);
  expect(guestPlain2.getAttribute('src')).toBe('http://127.0.0.1:4458/workspaces/ws-p2');

  view.rerender(renderProps('dialogue-1', 'tab-dialogue', retained));
  expect(visibleGuest(view.container)).toBe(guestDialogue);
  expect(guestDialogue.getAttribute('src')).toBe('http://127.0.0.1:4458/workspaces/ws-dlg/overview');

  view.rerender(renderProps('bot-a-session', 'tab-bot', retained));
  expect(visibleGuest(view.container)).toBe(guestBot);
  expect(guestBot.getAttribute('src')).toBe('http://127.0.0.1:4458/workspaces/ws-bot/tasks');
});

// 测试价值
// - 生产入口与可观察结果:GhostWorkspaceWebBody 按 retainedTabIds 释放已关闭伙伴或无工作空间
//   会话页签的 <webview>，同时保留其他已打开页签；被关闭对话再次打开 Buildr 时创建全新的首页 <webview>。
// - Bug / 规则依据:若不按页签生命周期清理，关闭页签后旧页面会残留或在重开时恢复旧导航。
// - 现有覆盖缺口:既有单测只测关闭伙伴，需同步覆盖普通无工作空间对话的关闭回收与重开。
// - 最小失败输入:dialogue-b 页签从 retainedTabIds 移除后再以新 tabId 重开。
// - tier:unit(jsdom)。
it('disposes a closed isolated Buildr guest while keeping other tabs intact and resets on reopen', async () => {
  const home = 'http://127.0.0.1:4458/?catalog=1';
  const resolveWorkspaceWeb = vi.fn(async (_id: string, session: string | null) => ({
    workspaceId: null,
    url: home,
    guestKey: session === 'bot-a-session' ? 'bot:alpha' : `session:${session}`,
  }));
  vi.stubGlobal('electronAPI', { ghosts: { resolveWorkspaceWeb } });

  const view = render(
    <GhostWorkspaceWebBody
      instanceId="buildr-workspace"
      sessionId="bot-a-session"
      tabId="tab-a"
      retainedTabIds={new Set(['tab-a', 'tab-b-1'])}
      mode="sidebar"
    />,
  );
  await waitFor(() => expect(view.container.querySelectorAll('webview')).toHaveLength(1));
  const guestA = view.container.querySelector('webview')!;

  view.rerender(
    <GhostWorkspaceWebBody
      instanceId="buildr-workspace"
      sessionId="dialogue-b"
      tabId="tab-b-1"
      retainedTabIds={new Set(['tab-a', 'tab-b-1'])}
      mode="sidebar"
    />,
  );
  await waitFor(() => expect(view.container.querySelectorAll('webview')).toHaveLength(2));
  const guestB1 = view.container.querySelector('webview:not([hidden] webview)')!;
  expect(guestB1).not.toBe(guestA);

  // Close dialogue-b's tab while bot-a remains open.
  view.rerender(
    <GhostWorkspaceWebBody
      instanceId="buildr-workspace"
      sessionId="bot-a-session"
      tabId="tab-a"
      retainedTabIds={new Set(['tab-a'])}
      mode="sidebar"
      visible={false}
    />,
  );
  await waitFor(() => expect(view.container.querySelectorAll('webview')).toHaveLength(1));
  expect(view.container.querySelector('webview')).toBe(guestA);

  // Reopen Buildr in dialogue-b with a new tabId: creates a fresh guest at home.
  view.rerender(
    <GhostWorkspaceWebBody
      instanceId="buildr-workspace"
      sessionId="dialogue-b"
      tabId="tab-b-2"
      retainedTabIds={new Set(['tab-a', 'tab-b-2'])}
      mode="sidebar"
    />,
  );
  await waitFor(() => expect(view.container.querySelectorAll('webview')).toHaveLength(2));
  const guestB2 = view.container.querySelector('webview:not([hidden] webview)')!;
  expect(guestB2).not.toBe(guestB1);
  expect(guestB2.getAttribute('src')).toBe(home);
});
