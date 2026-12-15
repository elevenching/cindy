// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type * as ReactI18next from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import { MessageStream } from '@/components/chat/MessageStream';
import type { ChatMessage } from '@/lib/makerChatStore';
import { mergeAgentBotActivityMessages } from '../agentBotActivityMessages';
import { BotAvatar } from '../BotAvatar';
import { BotChatQuoteComposerPreview } from '../BotChatQuoteViews';
import type { BotChatQuoteValue } from '../botChatQuoteContext';
import { setPendingBotReplyQuote, usePendingBotReplyQuote } from '../botDmQuote';
import { clearDraft } from '@/lib/composerDraftStore';
import { sessionComposerDraftKey } from '@/lib/sessionComposerDraftKey';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'chat.teammateProcess.took') return `用时 ${String(opts?.duration ?? '')}`;
      if (key === 'chat.workGroup.thought' && opts?.duration != null) return `思考 ${String(opts.duration)}`;
      if (key === 'chat.workGroup.thinking') return '思考中';
      if (key === 'chat.workGroup.working') return '执行中';
      if (key === 'bots.groupChat.quote.replyingTo') return `回复 ${String(opts?.name)}`;
      if (key === 'bots.dmThread.you') return '你';
      if (key === 'bots.duplex.supplementHere') return '补充到此活动';
      return key;
    },
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

vi.mock('@/components/chat/GhostToolCard', () => ({
  GhostToolCard: () => null,
  MailCardEditor: () => null,
  CARD_EXPAND_TOGGLE_EVENT: 'xdt-card-expand-toggle',
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

vi.mock('@/components/chat/MessageNavRail', () => ({
  MessageNavRail: () => null,
}));

function wrapUi(children: ReactNode) {
  return (
    <MemoryRouter>
      <Tooltip.Provider>{children}</Tooltip.Provider>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.stubGlobal('electronAPI', { onSelectionContextMenuAddToChat: () => () => {} });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearDraft(`${sessionComposerDraftKey('lane-cindy', null)}:bot-reply-quote`);
});

describe('Agent Bot activity Cindy Bot view reuse', () => {
  it('keeps the original question once and retains reminders without a matching request', () => {
    const notice: ChatMessage = {
      clientId: 'notice', role: 'assistant', content: 'Open the activity', isStreaming: false,
      buddyActivityQuestionSource: {
        sessionId: 'lane', requestId: 'request', messageClientId: 'question', taskLink: 'cindy://session/lane',
      },
    };
    const question: ChatMessage = {
      clientId: 'question', role: 'ask_user', content: 'Which plan?', isStreaming: false, askUserRequestId: 'request',
    };
    expect(mergeAgentBotActivityMessages([notice], [question])).toEqual([question]);
    expect(mergeAgentBotActivityMessages([notice], [])).toEqual([notice]);
    expect(mergeAgentBotActivityMessages([notice], [{ ...question, askUserRequestId: 'other' }])).toHaveLength(2);
  });

  it('renders Cindy Bot avatar, collapsible process block, and deduplicated reply without coding-agent turn headers', () => {
    const conversation: ChatMessage[] = [
      {
        clientId: 'user-1',
        role: 'user',
        content: '排查这个构建报错',
        createdAt: '2026-12-08T10:00:00.000Z',
      },
      {
        clientId: 'reply-1',
        role: 'assistant',
        content: '已经定位到构建失败原因。',
        turnCompleted: true,
        createdAt: '2026-12-08T10:00:05.000Z',
      },
    ];
    const lane: ChatMessage[] = [
      {
        clientId: 'lane-user-1',
        role: 'user',
        content: '[AGENT_BOT_ACTIVITY_INPUT] 排查这个构建报错',
        createdAt: '2026-12-08T10:00:00.100Z',
      },
      {
        clientId: 'lane-think-1',
        role: 'thinking',
        content: '检查构建输出日志',
        replyToClientId: 'agent-bot-activity-input:user-1',
        createdAt: '2026-12-08T10:00:01.000Z',
      },
      {
        clientId: 'lane-tool-1',
        role: 'tool_use',
        content: '',
        toolUseId: 'call-1',
        toolName: 'Read',
        toolInput: { file_path: '/repo/package.json' },
        replyToClientId: 'agent-bot-activity-input:user-1',
        createdAt: '2026-12-08T10:00:02.000Z',
      },
      {
        clientId: 'lane-result-1',
        role: 'tool_result',
        content: '{"name":"desktop"}',
        toolUseId: 'call-1',
        replyToClientId: 'agent-bot-activity-input:user-1',
        createdAt: '2026-12-08T10:00:03.000Z',
      },
      {
        clientId: 'lane-prose-1',
        role: 'assistant',
        content: '已经定位到构建失败原因。',
        botPrivateReply: true,
        turnCompleted: true,
        createdAt: '2026-12-08T10:00:04.000Z',
      },
    ];

    const merged = mergeAgentBotActivityMessages(conversation, lane);
    const onQuote = vi.fn();
    const quoteContext: BotChatQuoteValue = {
      sessionId: 'lane-cindy',
      names: { owner: '你', companion: 'Cindy' },
      getMessage: id => merged.find(item => item.clientId === id),
      showReplyTargets: false,
      isFirstReplyFor: () => false,
      quote: onQuote,
      locate: vi.fn(),
    };

    const view = render(wrapUi(
      <MessageStream
        sessionId="lane-cindy"
        ownerDeviceId={null}
        workingDir="/repo"
        messages={merged}
        historyLoaded
        readOnly={false}
        simplifiedBotConversation
        agentBotActivityProcess
        showLiveWorkPreview
        assistantAvatar={<BotAvatar bot={{ name: 'Cindy', avatar: '🌸', avatarColor: 'violet' }} size="sm" />}
      />,
    ));

    expect(quoteContext.getMessage('reply-1')?.content).toBe('已经定位到构建失败原因。');
    expect(screen.getAllByText('🌸').length).toBeGreaterThan(0);
    const process = view.container.querySelector<HTMLElement>('[data-teammate-process]');
    expect(process).toBeTruthy();
    const processToggle = within(process!).getByRole('button');
    expect(processToggle.getAttribute('aria-expanded')).toBe('false');
    expect(processToggle.textContent).toContain('用时');
    expect(screen.queryByText(/package\.json/)).toBeNull();
    expect(screen.getAllByText('已经定位到构建失败原因。')).toHaveLength(1);
    expect(view.container.querySelector('[data-testid="turn-execution-header"]')).toBeNull();
    fireEvent.click(processToggle);
    expect(processToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/package\.json/)).toBeTruthy();
  });

  it('renders isolated activity quote preview when quoting onto the lane composer draft key', () => {
    const laneDraftKey = sessionComposerDraftKey('lane-cindy', null);
    const reply: ChatMessage = {
      clientId: 'reply-2',
      role: 'assistant',
      content: '建议先重跑一次单测确认。',
    };
    setPendingBotReplyQuote(laneDraftKey, {
      clientId: 'reply-2',
      role: 'assistant',
      excerpt: '建议先重跑一次单测确认。',
      activityRootId: 'root-2',
    });

    function PreviewHarness() {
      const pending = usePendingBotReplyQuote(laneDraftKey);
      return pending ? (
        <BotChatQuoteComposerPreview
          composerKey={laneDraftKey}
          quote={pending}
          getMessage={id => (id === 'reply-2' ? reply : undefined)}
          names={{ owner: '你', companion: 'Cindy' }}
        />
      ) : null;
    }

    render(wrapUi(<PreviewHarness />));
    expect(screen.getByText('回复 Cindy')).toBeTruthy();
    expect(screen.getByText(/建议先重跑一次单测确认/)).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
  });

});
