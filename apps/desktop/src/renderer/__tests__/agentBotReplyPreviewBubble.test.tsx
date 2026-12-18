// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import i18n from '@/i18n';
import { MessageStream } from '@/components/chat/MessageStream';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { BotChatQuoteProvider } from '@/features/bots/botChatQuoteContext';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { makerChatStore, mapServerMessages } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';

const host = 'reply-preview-host';

vi.mock('@/components/chat/SessionLinkChip', () => ({
  SessionLinkChip: ({ href, label }: { href: string; label: string }) => <a href={href}>{label}</a>,
}));
vi.mock('@/lib/messageService', () => ({ aroundClientId: vi.fn() }));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({ workingDir: '', remoteHostId: null })),
}));

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.purgeSession(host);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const quoteValue = {
  sessionId: host, agentBotId: 'bot', names: { owner: 'You', companion: 'Buddy' },
  getMessage: () => undefined, isFirstReplyFor: () => false, showReplyTargets: false,
  locate: vi.fn(), locateGoalReference: vi.fn(),
};

function streamTree(messages: Message[]) {
  return (
    <MemoryRouter>
      <ConfirmDialogProvider>
        <TooltipProvider>
          <BotChatQuoteProvider value={quoteValue}>
            <MessageStream workingDir="" sessionId={host} messages={mapServerMessages(messages)}
              historyLoaded simplifiedBotConversation agentBotTimeline readOnly
              assistantAvatar={<span data-testid="bot-avatar">A</span>} />
          </BotChatQuoteProvider>
        </TooltipProvider>
      </ConfirmDialogProvider>
    </MemoryRouter>
  );
}

it('renders the reply preview as the assistant bubble and hands off to the final reply', async () => {
  const listeners: Array<(event: unknown, stamp: unknown) => void> = [];
  const subscribe = (listener: (event: unknown, stamp: unknown) => void) => {
    listeners.push(listener);
    return () => {};
  };
  const noop = () => () => {};
  vi.stubGlobal('electronAPI', {
    onSelectionContextMenuAddToChat: noop,
    maker: {
      listAgentBotActivities: vi.fn(async () => []),
      onBuddyActivityChanged: vi.fn(subscribe),
      onInteractionRequest: vi.fn(noop),
      onInteractionDismissed: vi.fn(noop),
    },
    localDb: {
      messages: { onCreated: vi.fn(noop), onDeleted: vi.fn(noop) },
    },
  });
  const user: Message = {
    id: 'user-message', sessionId: host, clientId: 'user-1', role: 'user',
    content: { text: '查一下' }, createdAt: '2026-12-18T01:00:00.000Z', toolUseId: null,
    agentMeta: { buddyParallel: { rootId: 'user-1', surface: 'agent-duplex', state: 'accepted',
      routingOutcome: 'classifying', targets: [{ rootId: 'user-1', state: 'accepted' }] } },
  };
  const view = render(streamTree([user]));
  const owner = getDataOwnerGeneration();
  const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
  act(() => {
    for (const listener of listeners) {
      listener({ botId: 'bot', replyPreview: { sessionId: host, inputId: 'user-1', text: '我会先核对。' } }, stamp);
    }
  });
  await waitFor(() => expect(document.querySelector('[data-agent-bot-reply-preview]')).toBeTruthy());
  const preview = document.querySelector('[data-agent-bot-reply-preview]')!;
  expect(preview.textContent).toBe('我会先核对。');
  expect(preview.matches('[data-bot-reply-bubble]')).toBe(true);
  expect(document.querySelectorAll('[data-bot-reply-bubble]')).toHaveLength(1);
  expect(screen.getByTestId('bot-avatar')).toBeTruthy();

  const finalReply: Message = {
    id: 'assistant-message', sessionId: host, clientId: 'buddy-parallel-answer:user-1', role: 'assistant',
    content: '我会先核对。', createdAt: '2026-12-18T01:00:01.000Z', toolUseId: null,
    agentMeta: { turnCompleted: true, assistantPhase: 'final_answer',
      buddyParallel: { rootId: 'user-1', surface: 'agent-duplex', state: 'completed',
        inputIds: ['user-1'], messageKind: 'delivery', targets: [{ rootId: 'user-1', state: 'completed' }] } },
  };
  view.rerender(streamTree([user, finalReply]));
  await waitFor(() => expect(document.querySelector('[data-agent-bot-reply-preview]')).toBeNull());
  expect(document.querySelectorAll('[data-agent-bot-reply-preview]')).toHaveLength(0);
});
