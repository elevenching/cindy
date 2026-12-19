// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import i18n from '@/i18n';
import { MessageStream } from '@/components/chat/MessageStream';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { BotChatQuoteProvider } from '@/features/bots/botChatQuoteContext';
import * as sessionOrigin from '@/features/device-link/stickySessionOrigin';
import { AskUserQuestionBubble } from '@/components/chat/AskUserQuestionBubble';
import { makerChatStore, mapServerMessages } from '@/lib/makerChatStore';
import { aroundClientId } from '@/lib/messageService';
import type { Message } from '@/lib/ccAgent.types';

vi.mock('@/components/chat/SessionLinkChip', () => ({
  SessionLinkChip: ({ href, label }: { href: string; label: string }) => <a href={href}>{label}</a>,
}));
vi.mock('@/lib/messageService', () => ({ aroundClientId: vi.fn() }));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({ workingDir: '', remoteHostId: null })),
}));

const host = 'isolated-buddy';
const activity = 'isolated-activity';
const execution = 'isolated-execution';
const question = { question: 'Which plan?', options: [{ label: 'Plan A' }, { label: 'Plan B' }] };

function questionFixture(sessionId: string) {
  const source = {
    sessionId, requestId: sessionId + '-question', messageClientId: sessionId + '-row',
    taskLink: 'cindy://session/' + sessionId + '?device=local',
  };
  const content = { requestId: source.requestId, questions: [question], delivery: 'async' };
  const request = { kind: 'ask_user_question', ...content };
  const row: Message = {
    id: 'row', sessionId, clientId: source.messageClientId, role: 'ask_user',
    content: { ...content, status: 'pending' },
    createdAt: '2026-12-10T01:00:00.000Z', toolUseId: null, agentMeta: null,
  };
  const notice: Message = {
    ...row, id: 'notice', sessionId: host, role: 'assistant', content: 'Needs your attention',
    clientId: sessionId === activity ? 'agent-bot-publication:notice' : 'buddy-activity:decision:notice',
    agentMeta: {
      turnCompleted: true, assistantPhase: 'final_answer', buddyActivityQuestionSource: source,
      ...(sessionId === activity && {
        replyToClientId: 'follow-up',
        buddyParallel: { rootId: 'root', inputIds: ['follow-up'], messageKind: 'question', surface: 'agent-duplex', state: 'completed' },
      }),
    },
  };
  return { source, request, row, notice };
}

function renderChat(notice: Message, { readOnly = false, timeline = true } = {}) {
  return render(<MemoryRouter><ConfirmDialogProvider><TooltipProvider>
    <BotChatQuoteProvider value={{
      sessionId: host, agentBotId: 'bot', names: { owner: 'You', companion: 'Buddy' },
      getMessage: clientId => ({ clientId, role: 'user', content: 'Proceed with the plan' }),
      isFirstReplyFor: () => true, showReplyTargets: true, locate: vi.fn(),
    }}>
      <MessageStream workingDir="" sessionId={host} messages={mapServerMessages([notice])}
        historyLoaded simplifiedBotConversation agentBotTimeline={timeline} readOnly={readOnly} />
    </BotChatQuoteProvider>
  </TooltipProvider></ConfirmDialogProvider></MemoryRouter>);
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.mocked(aroundClientId).mockReset();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const subscribe = () => () => {};
  vi.stubGlobal('electronAPI', {
    onSelectionContextMenuAddToChat: subscribe,
    maker: { listAgentBotActivities: async () => [], onBuddyActivityChanged: subscribe,
      onInteractionRequest: subscribe, onInteractionDismissed: subscribe },
    localDb: { messages: { onCreated: subscribe, onDeleted: subscribe } },
  });
});

afterEach(() => {
  cleanup();
  makerChatStore.__teardownGlobalListeners();
  for (const id of [host, activity, execution]) makerChatStore.purgeSession(id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['read-only', 'activity transcript', 'no reference', 'ordinary post', 'remote source'] as const)(
  'keeps the reminder without reading an interactive question for %s', async scenario => {
    const { notice } = questionFixture(activity);
    if (scenario === 'no reference') delete notice.agentMeta!.buddyActivityQuestionSource;
    if (scenario === 'ordinary post') notice.agentMeta!.buddyParallel!.messageKind = 'chat';
    if (scenario === 'remote source') {
      vi.spyOn(sessionOrigin, 'getStickySessionDeviceId').mockImplementation(id => id === activity ? 'remote' : undefined);
    }
    const view = renderChat(notice, { readOnly: scenario === 'read-only', timeline: scenario !== 'activity transcript' });
    expect(await view.findByText('Needs your attention')).toBeTruthy();
    expect(aroundClientId).not.toHaveBeenCalled();
  },
);

it.each([
  [activity, 'buddy chat'], [activity, 'source'],
  [execution, 'buddy chat'], [execution, 'source'],
])('answers a question from %s once via %s and syncs both views', async (sessionId, place) => {
  const { source, request, row, notice } = questionFixture(sessionId);
  let pending = true;
  let answeredRow = row;
  const other = { request: { ...request, requestId: 'different-request' }, persistId: 'different-row' };
  const getPendingInteractions = vi.fn(async (id: string) => {
    if (id !== source.sessionId) return [];
    return pending ? [other, { request, persistId: source.messageClientId }] : [other];
  });
  let finishAnswer: () => void = () => {};
  const answerReceipt = new Promise<void>(resolve => { finishAnswer = resolve; });
  const resolveInteraction = vi.fn(async (_id: string, decision: { answers: Record<string, string> }) => {
    await answerReceipt;
    pending = false;
    answeredRow = { ...row, content: { ...row.content as object, status: 'answered', answers: decision.answers } };
    return { accepted: true };
  });
  vi.stubGlobal('electronAPI', {
    ...window.electronAPI,
    maker: {
      ...window.electronAPI.maker,
      getPendingInteractions, resolveInteraction,
      onEvent: vi.fn(() => () => {}),
      onInteractionRequest: vi.fn(() => () => {}),
      onInteractionDismissed: vi.fn(() => () => {}),
      onStatusChanged: vi.fn(() => () => {}),
      onInputProjection: vi.fn(() => () => {}),
    },
    deviceLink: {
      onRemotePush: vi.fn(() => () => {}),
      onStatusChanged: vi.fn(() => () => {}),
      onPresenceChanged: vi.fn(() => () => {}),
    },
    localDb: {
      messages: {
        onCreated: vi.fn(() => () => {}),
        onDeleted: vi.fn(() => () => {}),
        onErrorPersisted: vi.fn(() => () => {}),
      },
    },
  });
  vi.mocked(aroundClientId).mockImplementation(async () => [answeredRow]);
  makerChatStore.initGlobalListeners();

  const view = renderChat(notice);
  if (sessionId === activity) {
    expect(view.getByText('Proceed with the plan')).toBeTruthy();
    expect(view.getByRole('button', { name: i18n.t('bots.duplex.viewActivity') })).toBeTruthy();
  }
  expect((await view.findByRole('link', { name: i18n.t('chat.botTaskLetter.openTask') })).getAttribute('href')).toBe(source.taskLink);
  expect(view.getByText('Which plan?')).toBeTruthy();
  const answer = { [question.question]: 'Plan A' };

  await act(async () => {
    if (place === 'buddy chat') fireEvent.click(view.getByText('Plan A'));
    else makerChatStore.answerUserQuestion(source.sessionId, source.requestId, answer);
  });
  await waitFor(() => expect(resolveInteraction).toHaveBeenCalledTimes(1));
  act(() => makerChatStore.answerUserQuestion(source.sessionId, source.requestId, answer));
  expect(resolveInteraction).toHaveBeenCalledTimes(1);
  await act(async () => finishAnswer());
  await waitFor(() => expect(view.getByTestId('ask-user-history-bubble')).toBeTruthy());
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(source.requestId, { kind: 'ask_user_question', answers: answer });
  expect(getPendingInteractions).toHaveBeenCalledWith(source.sessionId);
  expect(makerChatStore.getSnapshot(host).pendingAskUser).toBeNull();
  expect(makerChatStore.getSnapshot(source.sessionId).pendingAskUserQueue?.map(q => q.requestId))
    .toEqual([other.request.requestId]);
  const original = makerChatStore.getSnapshot(source.sessionId).messages.find(message => message.clientId === source.messageClientId);
  expect(original).toMatchObject({ askUserStatus: 'answered', askUserAnswers: answer });
  expect(view.getByTestId('ask-user-history-bubble').textContent).toContain('Plan A');
  view.unmount();

  const saved = render(<AskUserQuestionBubble message={original!} readOnly />);
  expect(saved.getByTestId('ask-user-history-bubble').textContent).toContain('Plan A');
  saved.unmount();
  makerChatStore.purgeSession(source.sessionId);
  const reopened = renderChat(notice);
  expect((await reopened.findByTestId('ask-user-history-bubble')).textContent).toContain('Plan A');
  expect(resolveInteraction).toHaveBeenCalledTimes(1);
});
