// @vitest-environment jsdom
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from "@/cindy-brain/PluginUiContributions";

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';

const openActivity = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/features/bots/AgentBotActivityWorkspace', () => ({ openActivity }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'copy-test' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
beforeEach(() => {
  vi.spyOn(console, 'error');
});
afterEach(async () => {
  try {
    await act(async () => { cleanup(); });
    expect(vi.mocked(console.error).mock.calls.filter(([message]) =>
      typeof message === 'string' && message.includes('not wrapped in act'),
    )).toEqual([]);
  } finally {
    vi.restoreAllMocks();
  }
});

import type { ClipboardEvent, ReactNode } from 'react';
import { handleAssistantCopy } from '@/lib/assistantSelectionCopy';
import { AssistantMessage } from '../AssistantMessage';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { BotChatQuoteProvider } from '@/features/bots/botChatQuoteContext';

const LIST = '1. alpha\n2. beta [link](https://example.com), **bold**\n3. gamma';

type Pick = (root: HTMLElement) => [Node, number, Node, number];

async function copy(render_: (content: string) => Promise<HTMLElement>, pick: Pick) {
  const root = await render_(LIST);
  const [startNode, startOffset, endNode, endOffset] = pick(root);
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  const setData = vi.fn();
  const notPrevented = fireEvent.copy(root.querySelector('.msg-markdown')!, {
    clipboardData: { setData },
  });
  const html = setData.mock.calls.find(([type]) => type === 'text/html')?.[1] as string | undefined;
  return { prevented: !notPrevented, setData, html };
}

async function renderSettled(element: ReactNode): Promise<HTMLElement> {
  let container!: HTMLElement;
  await act(async () => {
    ({ container } = render(element));
  });
  return container;
}

const renderAssistant = (content: string) =>
  renderSettled(
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <AssistantMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/w" content={content} />
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );

const renderPlain = (content: string) =>
  renderSettled(<MarkdownRenderer workingDir="/w" content={content} />);

const items = (root: HTMLElement) => root.querySelectorAll('li');
const wholeItem2: Pick = (root) => {
  const li = items(root)[1];
  const linkText = li.querySelector('a')!.firstChild!;
  return [li.firstChild!, 0, linkText, linkText.textContent!.length];
};

describe('assistant reply copy', () => {
  it('writes the item without the list wrapper (#7416)', async () => {
    const { prevented, setData, html } = await copy(renderAssistant, wholeItem2);
    expect(prevented).toBe(true);
    expect(setData).toHaveBeenCalledWith('text/plain', 'beta link');
    expect(html).not.toMatch(/<\/?(ol|li)\b/);
  });

  it('keeps the link when only its text is selected', async () => {
    const { html } = await copy(renderAssistant, (root) => {
      const linkText = items(root)[1].querySelector('a')!.firstChild!;
      return [linkText, 0, linkText, 4];
    });
    expect(html).toMatch(/<a [^>]*href="https:\/\/example\.com"[^>]*>link<\/a>/);
  });

  it('leaves a multi-item selection to native copy', async () => {
    const { prevented, setData } = await copy(renderAssistant, (root) => [
      items(root)[0].firstChild!,
      0,
      items(root)[2].firstChild!,
      5,
    ]);
    expect(prevented).toBe(false);
    expect(setData).not.toHaveBeenCalled();
  });

  it('leaves a selection outside the reply DOM (portal preview) to native copy', async () => {
    const root = await renderAssistant(LIST);
    const [startNode, startOffset, endNode, endOffset] = wholeItem2(root);
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    const setData = vi.fn();
    const preventDefault = vi.fn();
    const portalHost = document.createElement('div');
    document.body.appendChild(portalHost);
    try {
      handleAssistantCopy({
        currentTarget: portalHost,
        clipboardData: { setData },
        preventDefault,
      } as unknown as ClipboardEvent<HTMLElement>);
      expect(setData).not.toHaveBeenCalled();
      expect(preventDefault).not.toHaveBeenCalled();
    } finally {
      portalHost.remove();
      window.getSelection()!.removeAllRanges();
    }
  });

  it('drops the zero-size link menu anchor inside the copied item (TextEdit line break)', async () => {
    const { html } = await copy(renderAssistant, (root) => {
      const li = items(root)[1];
      return [li, 0, li, li.childNodes.length];
    });
    expect(html).not.toContain('data-fixed-menu-anchor');
    expect(html).toMatch(/link<\/a>, <strong[^>]*>bold<\/strong>/);
  });

  it('leaves the same selection outside an assistant reply to native copy', async () => {
    const { prevented, setData } = await copy(renderPlain, wholeItem2);
    expect(prevented).toBe(false);
    expect(setData).not.toHaveBeenCalled();
  });
});

describe('assistant activity links', () => {
  const goals = [
    { rootId: 'goal-1', title: 'First' },
    { rootId: 'goal-2', title: 'Second' },
    { rootId: 'goal-3', title: 'Third' },
  ];
  const reply = (props: {
    agentBotActivityId?: string;
    agentBotSpeakerLabel?: string;
    launchedGoals?: typeof goals;
    showActionBar?: boolean;
  }) => (
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <BotChatQuoteProvider value={{
            sessionId: 'lead-1',
            agentBotId: 'bot-1',
            names: { owner: 'Owner', companion: 'Bot' },
            getMessage: () => undefined,
            isFirstReplyFor: () => false,
            showReplyTargets: false,
            locate: () => {},
          }}>
            <AssistantMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              workingDir="/w"
              content="Done"
              currentSessionId="lead-1"
              messageClientId="assistant-1"
              showActionBar
              simplifiedBotConversation
              {...props}
            />
          </BotChatQuoteProvider>
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>
  );

  it('orders actions before the hover-revealed activity target outside the assistant bubble', async () => {
    const container = await renderSettled(reply({ agentBotActivityId: 'activity-1', agentBotSpeakerLabel: 'Task long title' }));
    const bubble = container.querySelector('[data-bot-reply-bubble]');
    const target = screen.getByRole('button', { name: 'bots.duplex.viewActivity · Task long title' });
    const copyButton = screen.getByRole('button', { name: 'chat.messageActionBar.copy' });
    expect(bubble?.contains(target)).toBe(false);
    let row = target.parentElement;
    while (row && !row.contains(copyButton)) row = row.parentElement;
    expect(row?.contains(bubble)).toBe(false);
    const footer = target.closest('[data-agent-bot-activity-footer]');
    expect(footer?.className).toContain('opacity-0');
    expect(footer?.className).toContain('group-hover/message:opacity-100');
    expect(copyButton.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps a single launched goal directly clickable without a disclosure', async () => {
    await renderSettled(reply({ launchedGoals: goals.slice(0, 1) }));
    expect(screen.queryByRole('button', { name: 'bots.duplex.viewActivities' })).toBeNull();
    fireEvent.click(screen.getByText('First'));
    expect(openActivity).toHaveBeenLastCalledWith({ botId: 'bot-1', sessionId: 'lead-1' }, 'goal-1');
  });

  it('expands all goals separately from opening them and resets when the message is no longer hovered', async () => {
    const root = await renderSettled(reply({ launchedGoals: goals }));
    const message = root.querySelector('[data-selection-quote-scope]')!;
    fireEvent.pointerEnter(message);
    const toggle = screen.getByRole('button', { name: 'bots.duplex.viewActivities', expanded: false });
    expect(screen.queryByText('Second')).toBeNull();
    expect(screen.queryByText('Third')).toBeNull();
    openActivity.mockClear();
    toggle.focus();
    fireEvent.click(toggle, { detail: 1 });
    expect(document.activeElement).not.toBe(toggle);
    expect(openActivity).not.toHaveBeenCalled();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    for (const goal of goals) {
      fireEvent.click(screen.getByText(goal.title));
      expect(openActivity).toHaveBeenLastCalledWith({ botId: 'bot-1', sessionId: 'lead-1' }, goal.rootId);
    }
    fireEvent.pointerLeave(message);
    expect(screen.queryByText('Second')).toBeNull();
    fireEvent.pointerEnter(message);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Third')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText('Third')).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByText('Third')).toBeNull();
  });

  it('resets expansion when the action bar disappears and comes back', async () => {
    const view = render(reply({ launchedGoals: goals }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.duplex.viewActivities' }));
    expect(screen.getByText('Second')).toBeTruthy();
    view.rerender(reply({ launchedGoals: goals, showActionBar: false }));
    expect(screen.queryByText('Second')).toBeNull();
    view.rerender(reply({ launchedGoals: goals }));
    expect(screen.getByRole('button', { name: 'bots.duplex.viewActivities', expanded: false })).toBeTruthy();
    expect(screen.queryByText('Second')).toBeNull();
    await act(async () => {});
  });

  it('keeps goals visible during keyboard navigation and collapses when focus leaves', async () => {
    const root = await renderSettled(reply({ launchedGoals: goals }));
    const toggle = screen.getByRole('button', { name: 'bots.duplex.viewActivities' });
    toggle.focus();
    fireEvent.click(toggle);
    fireEvent.pointerLeave(root.querySelector('[data-selection-quote-scope]')!);
    fireEvent.mouseOver(document.body);
    const second = screen.getByRole('button', { name: 'bots.duplex.viewActivity · Second' });
    act(() => second.focus());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await act(async () => second.blur());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });
});
