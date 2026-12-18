// @vitest-environment jsdom

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import i18n from '@/i18n';
import { MessageStream } from '@/components/chat/MessageStream';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { BotChatQuoteProvider } from '@/features/bots/botChatQuoteContext';
import { makerChatStore, mapServerMessages } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';

const host = 'referenced-goal-host';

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

it('renders a persisted referenced goal above the user message and locates it without activity targets', async () => {
  const listAgentBotActivities = vi.fn(async () => [{
    rootId: 'goal-ref', title: '整理旧目标', sourceClientId: 'goal-source-message', sessionId: null, updatedAt: 1,
    state: 'completed', canSupplement: false, projects: [],
  }]);
  const subscribe = () => () => {};
  vi.stubGlobal('electronAPI', {
    onSelectionContextMenuAddToChat: () => () => {},
    maker: {
      listAgentBotActivities,
      onBuddyActivityChanged: vi.fn(subscribe),
      onInteractionRequest: vi.fn(subscribe),
      onInteractionDismissed: vi.fn(subscribe),
    },
    localDb: {
      messages: { onCreated: vi.fn(subscribe), onDeleted: vi.fn(subscribe) },
    },
  });
  const locateGoalReference = vi.fn();
  const message: Message = {
    id: 'message-ref', sessionId: host, clientId: 'user-ref', role: 'user',
    content: { text: '继续这件事', referencedGoalId: 'goal-ref' },
    createdAt: '2026-12-18T01:00:00.000Z', toolUseId: null,
    agentMeta: { buddyParallel: { rootId: 'user-ref', surface: 'agent-duplex', state: 'completed', targets: [] } },
  };
  const view = render(<MemoryRouter><ConfirmDialogProvider><TooltipProvider>
    <BotChatQuoteProvider value={{
      sessionId: host, agentBotId: 'bot', names: { owner: 'You', companion: 'Buddy' },
      getMessage: clientId => clientId === 'goal-source-message'
        ? { clientId, role: 'user', content: '原始请求正文' } : undefined,
      isFirstReplyFor: () => false, showReplyTargets: false, locate: vi.fn(), locateGoalReference,
    }}>
      <MessageStream workingDir="" sessionId={host} messages={mapServerMessages([message])}
        historyLoaded simplifiedBotConversation agentBotTimeline readOnly />
    </BotChatQuoteProvider>
  </TooltipProvider></ConfirmDialogProvider></MemoryRouter>);
  await waitFor(() => expect(listAgentBotActivities).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: host, rootIds: ['goal-ref'],
  })));
  const reference = await view.findByText('Reference · 整理旧目标');
  expect(view.getByText('继续这件事').compareDocumentPosition(reference) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  fireEvent.click(reference.closest('button')!);
  expect(locateGoalReference).toHaveBeenCalledWith('goal-source-message');
});
