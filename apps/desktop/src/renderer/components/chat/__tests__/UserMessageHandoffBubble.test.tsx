// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string, opts?: { name?: string }) =>
      opts?.name ? `${key}:${opts.name}` : key,
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../useForkAtMessage', () => ({ useForkAtMessage: () => async () => {}, textToTiptapDoc: () => null }));
vi.mock('../useDeleteMessage', () => ({ useDeleteMessage: () => async () => {} }));

import { Tooltip } from '@/components/ui/tooltip';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';
import { parseUserContent } from '@/lib/imageRef';
import { toMessageAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { UserMessage } from '../UserMessage';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('UserMessage handoff bubble presentation', () => {
  it('renders verbatim request, necessary background, original attachments, and buddy badge without hardcoded protocol tails', () => {
    const imageUrl = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    const body = '那就按这个方案改吧，核心是基于官方的规则，加上我们解决 指令变形 的优化，消息原样转发，再带上附件等，不用再额外加一堆有的没的。\n\n必要背景：原任务 675ae745；不要重启共享 Cindy Dev。';
    const persistedContent = JSON.stringify({
      text: body,
      images: [{ url: imageUrl, mimeType: 'image/png', originalName: 'right-tab.png' }],
      files: [{ name: 'notes.md', path: '/tmp/notes.md' }],
    });

    const parsed = parseUserContent(persistedContent);
    const automationOrigin = toMessageAutomationOrigin({
      kind: 'session',
      senderSessionId: '4520b633-4ea0-4880-86e6-80e761e20486',
      senderBotId: 'cindy-default',
      senderBotName: 'Cindy',
      displayText: body,
      buddyActivity: { activityId: '2d186412-236d-5252-a447-fe53d4214a68', kind: 'project' },
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/cc-agent/exec-1']}>
        <SessionNavigationModeProvider mode="route-owner" sidebarTargetSessionId="exec-1">
          <ChatSessionFileProvider value={{ sessionId: 'exec-1', workingDir: '/repo/cindy', origin: { kind: 'local' }, localConfirmed: true }}>
            <UserMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content={parsed.text}
              images={parsed.images}
              files={parsed.files}
              workingDir="/repo/cindy"
              sessionId="exec-1"
              messageClientId="handoff-msg-1"
              automationOrigin={automationOrigin}
            />
          </ChatSessionFileProvider>
        </SessionNavigationModeProvider>
      </MemoryRouter>,
      { wrapper: Tooltip.Provider },
    );

    expect(screen.getByText(/chat\.userMessage\.botSentNamed:Cindy/)).toBeTruthy();
    expect(screen.getByAltText('right-tab.png').getAttribute('src')).toBe(imageUrl);
    expect(screen.getByRole('button', { name: 'notes.md' })).toBeTruthy();

    const bubble = container.querySelector('[data-user-message-bubble=""]');
    expect(bubble?.textContent).toContain('那就按这个方案改吧');
    expect(bubble?.textContent).toContain('必要背景：原任务 675ae745；不要重启共享 Cindy Dev。');
    expect(container.textContent).not.toContain('[Buddy activity');
    expect(container.textContent).not.toContain('send_to_session');
  });

  it('keeps the status footer under an attachment inside the bubble and actions outside', () => {
    const imageUrl = 'cindy-media://blobs/' + 'e'.repeat(64) + '.png';
    const { container } = render(
      <MemoryRouter>
        <UserMessage
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          content=""
          images={[{ url: imageUrl, mimeType: 'image/png', originalName: 'attachment.png' }]}
          workingDir=""
          sessionId="lead"
          messageClientId="image-only"
          simplifiedBotConversation
          activityFooter={<div data-agent-bot-activity-footer="">Received</div>}
        />
      </MemoryRouter>,
      { wrapper: Tooltip.Provider },
    );
    const bubble = container.querySelector('[data-user-message-bubble]');
    const footer = bubble?.lastElementChild;
    expect(footer?.hasAttribute('data-agent-bot-activity-footer')).toBe(true);
    expect(bubble?.contains(screen.getByAltText('attachment.png'))).toBe(true);
    const controls = container.querySelector('[data-user-msg-id] [data-chat-copy-exclude]');
    expect(controls).toBeTruthy();
    expect(bubble?.contains(controls)).toBe(false);
  });
});
