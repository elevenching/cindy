// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GhostWorkspaceWebBody } from '../GhostWorkspaceWebBody';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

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

  view.rerender(renderProps('plain-2', 'tab-plain-2', retained, '/tmp/plain'));
  await waitFor(() => expect(view.container.querySelectorAll('webview')).toHaveLength(4));
  const guestPlain2 = visibleGuest(view.container)!;
  expect(guestPlain2).not.toBe(guestPlain1);
  expect(guestPlain2.getAttribute('src')).toBe(home);
  guestPlain2.setAttribute('src', 'http://127.0.0.1:4458/workspaces/ws-p2');

  view.rerender(renderProps('disabled-session', 'tab-disabled', retained, '/tmp/disabled'));
  await waitFor(() => expect(view.getByText('workspaceWeb.noWorkspace')).toBeTruthy());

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
