// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import i18n from '@/i18n';
import { MessageStream } from '@/components/chat/MessageStream';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { BotChatQuoteProvider } from '@/features/bots/botChatQuoteContext';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { makerChatStore, mapServerMessages, type ChatMessage } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';

const host = 'reply-preview-host';
const inputId = 'buddy-parallel:11111111-1111-1111-1111-111111111111';

vi.mock('@/components/chat/SessionLinkChip', () => ({
  SessionLinkChip: ({ href, label }: { href: string; label: string }) => <a href={href}>{label}</a>,
}));
vi.mock('@/lib/messageService', () => ({ aroundClientId: vi.fn() }));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({ workingDir: '', remoteHostId: null })),
}));

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(800);
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(800);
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
  getMessage: (clientId: string) => clientId === inputId
    ? { clientId: inputId, role: 'user', content: '查一下' } as ChatMessage
    : undefined,
  isFirstReplyFor: () => true, showReplyTargets: false,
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

it.each(['direct', 'delivery'])('waits for the confirmed %s reply before showing its quote and content', async kind => {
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
    id: 'user-message', sessionId: host, clientId: inputId, role: 'user',
    content: { text: '查一下' }, createdAt: '2026-12-18T01:00:00.000Z', toolUseId: null,
    agentMeta: { buddyParallel: { rootId: inputId, surface: 'agent-duplex', state: 'accepted',
      routingOutcome: 'classifying', targets: [{ rootId: inputId, state: 'accepted' }] } },
  };
  const accepted: Message = {
    ...user, agentMeta: { buddyParallel: { rootId: inputId, surface: 'agent-duplex', state: 'accepted' } },
  };
  const view = render(streamTree([accepted]));
  await waitFor(() => expect(document.querySelector('[data-agent-bot-pending-reply]')).toBeTruthy());
  const expectPending = (label: string) => {
    const pending = document.querySelectorAll('[data-agent-bot-pending-reply]');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.textContent).toContain(label.replace(/…|\.{3}/, ''));
    expect(pending[0]?.querySelector('[data-testid="bot-avatar"]')).toBeTruthy();
    expect(document.querySelector('[data-bot-reply-bubble], [data-bot-reply-target]')).toBeNull();
    expect(screen.queryByText('未确认')).toBeNull();
  };
  expectPending(i18n.t('ccAgent.agentStatus.thinking'));
  view.rerender(streamTree([user]));
  expectPending(i18n.t('ccAgent.agentStatus.thinking'));
  const owner = getDataOwnerGeneration();
  act(() => {
    for (const listener of listeners) listener({ botId: 'bot', replyPreview: { sessionId: host, inputId: 'other', text: '未确认' } },
      { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation });
  });
  expectPending(i18n.t('ccAgent.agentStatus.thinking'));
  act(() => {
    for (const listener of listeners) listener({ botId: 'bot', replyPreview: { sessionId: host, inputId, text: '未确认' } },
      { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation });
  });
  expectPending(i18n.t('ccAgent.agentStatus.replying'));
  const finalReply: Message = {
    id: 'assistant-message', sessionId: host, clientId: 'agent-bot-publication:fixture', role: 'assistant',
    content: '我会先核对。', createdAt: '2026-12-18T01:00:01.000Z', toolUseId: null,
    agentMeta: { turnCompleted: true, assistantPhase: 'final_answer', ...(kind === 'direct'
      ? { replyToClientId: inputId }
      : { buddyParallel: { rootId: inputId, surface: 'agent-duplex', state: 'completed',
        inputIds: [inputId], messageKind: 'delivery', targets: [{ rootId: inputId, state: 'completed' }] } }) },
  };
  const routed: Message = {
    ...user,
    agentMeta: { buddyParallel: { rootId: 'first', surface: 'agent-duplex', state: 'running',
      routingOutcome: 'routed', targets: [
        { rootId: 'first', state: 'running', new: { kind: 'project', goal: '新目标甲' } },
        { rootId: 'existing', state: 'running', speakerLabel: '已有目标' },
        { rootId: 'second', state: 'running', new: { kind: 'project', goal: '新目标乙' } },
      ] } },
  };
  if (kind === 'direct') {
    view.rerender(streamTree([routed, { ...finalReply, id: 'other', clientId: 'other', agentMeta: {
      turnCompleted: true, assistantPhase: 'final_answer', replyToClientId: 'another-input',
    } }]));
    expect(document.querySelector('[data-agent-bot-pending-reply]')).toBeTruthy();
    view.rerender(streamTree([routed]));
    expectPending(i18n.t('ccAgent.agentStatus.processing'));
  } else {
    view.rerender(streamTree([user, { ...accepted, id: 'next', clientId: 'next' }]));
    expectPending(i18n.t('ccAgent.agentStatus.thinking'));
    for (const state of ['failed', 'completed', 'interrupted'] as const) {
      view.rerender(streamTree([{ ...user, agentMeta: { buddyParallel: { rootId: inputId, surface: 'agent-duplex', state } } }]));
      expect(document.querySelector('[data-agent-bot-pending-reply]')).toBeNull();
    }
    view.rerender(streamTree([user]));
  }
  view.rerender(streamTree([kind === 'direct' ? routed : user, finalReply]));
  await waitFor(() => expect(document.querySelector('[data-agent-bot-pending-reply]')).toBeNull());
  await waitFor(() => expect(document.querySelectorAll('[data-bot-reply-bubble]')).toHaveLength(1));
  expect(document.querySelector('[data-bot-reply-bubble]')?.textContent).toContain('我会先核对。');
  expect(document.querySelector(`[data-bot-reply-target="${inputId}"]`)?.textContent).toContain('查一下');
  const row = document.querySelector<HTMLElement>('[data-message-client-id="agent-bot-publication:fixture"]')!;
  const footer = within(row);
  if (kind === 'direct') {
    expect(footer.getByText('新目标甲')).toBeTruthy();
    expect(footer.queryByText('新目标乙')).toBeNull();
    const toggle = footer.getByRole('button', { name: i18n.t('bots.duplex.viewActivities', { total: 2 }), expanded: false });
    fireEvent.click(toggle);
    expect(footer.getByText('新目标乙')).toBeTruthy();
    expect(footer.queryByText('已有目标')).toBeNull();
  } else {
    expect(row.querySelectorAll('[data-agent-bot-activity-footer]')).toHaveLength(1);
  }
});
