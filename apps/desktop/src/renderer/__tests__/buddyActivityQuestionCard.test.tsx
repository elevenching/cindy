// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { BuddyActivityQuestionCard } from '@/components/chat/BuddyActivityQuestionCard';
import { AskUserQuestionBubble } from '@/components/chat/AskUserQuestionBubble';
import { makerChatStore } from '@/lib/makerChatStore';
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
const source = {
  sessionId: 'isolated-execution',
  requestId: 'isolated-question',
  messageClientId: 'isolated-question-row',
  taskLink: 'cindy://session/isolated-execution?device=local',
};
const question = { question: 'Which plan?', options: [{ label: 'Plan A' }, { label: 'Plan B' }] };
const request = { delivery: 'async', kind: 'ask_user_question', requestId: source.requestId, questions: [question] };
const row: Message = {
  id: 'row', sessionId: source.sessionId, clientId: source.messageClientId, role: 'ask_user',
  content: { requestId: source.requestId, questions: [question], status: 'pending' },
  createdAt: '2026-12-10T01:00:00.000Z', toolUseId: null, agentMeta: null,
};

beforeEach(async () => {
  await i18n.changeLanguage('en');
  makerChatStore.purgeSession(source.sessionId);
});

afterEach(() => {
  cleanup();
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.purgeSession(source.sessionId);
  vi.unstubAllGlobals();
});

it.each([
  ['buddy chat', false],
  ['activity', false],
  ['buddy chat', true],
  ['activity', true],
] as const)('settles once from %s with cancellation %s and mirrors the result', async (place, cancel) => {
  let pending = true;
  let answeredRow = row;
  const getPendingInteractions = vi.fn(async () => pending ? [{ request, persistId: source.messageClientId }] : []);
  let finishAnswer: () => void = () => {};
  const answerReceipt = new Promise<void>(resolve => { finishAnswer = resolve; });
  const resolveInteraction = vi.fn(async (_id: string, decision: { answers: Record<string, string> }) => {
    await answerReceipt;
    pending = false;
    answeredRow = { ...row, content: { ...row.content as object, status: cancel ? 'cancelled' : 'answered', answers: decision.answers } };
    return { accepted: true };
  });
  vi.stubGlobal('electronAPI', {
    maker: {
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

  const view = render(<BuddyActivityQuestionCard source={source} hostSessionId={host} reminder="Open the execution task" />);
  expect((await view.findByRole('link', { name: i18n.t('chat.botTaskLetter.openTask') })).getAttribute('href')).toBe(source.taskLink);
  expect(view.getByText('Which plan?')).toBeTruthy();
  const answer = cancel ? {} : { [question.question]: 'Plan A' };

  await act(async () => {
    if (place === 'buddy chat') fireEvent.click(cancel ? view.getByTestId('ask-user-close') : view.getByText('Plan A'));
    else makerChatStore.answerUserQuestion(source.sessionId, source.requestId, answer);
  });
  await waitFor(() => expect(resolveInteraction).toHaveBeenCalledTimes(1));
  act(() => makerChatStore.answerUserQuestion(source.sessionId, source.requestId, answer));
  expect(resolveInteraction).toHaveBeenCalledTimes(1);
  await act(async () => finishAnswer());
  await waitFor(() => expect(view.getByTestId('ask-user-history-bubble')).toBeTruthy());
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(source.requestId, { kind: 'ask_user_question', answers: answer, ...(cancel ? { dismissed: true } : {}) });
  expect(getPendingInteractions).toHaveBeenCalledWith(source.sessionId);
  expect(makerChatStore.getSnapshot(host).pendingAskUser).toBeNull();
  const original = makerChatStore.getSnapshot(source.sessionId).messages.find(message => message.clientId === source.messageClientId);
  if (cancel) {
    expect(original).toMatchObject({ askUserStatus: 'expired' });
    expect(view.queryByTestId('ask-user-close')).toBeNull();
    view.unmount();
    makerChatStore.purgeSession(source.sessionId);
    const history = render(<BuddyActivityQuestionCard source={source} hostSessionId={host} reminder="Open the activity" />);
    expect(await history.findByTestId('ask-user-history-bubble')).toBeTruthy();
    expect(history.queryByTestId('ask-user-close')).toBeNull();
    expect(resolveInteraction).toHaveBeenCalledTimes(1);
    return;
  }
  expect(original).toMatchObject({ askUserStatus: 'answered', askUserAnswers: answer });
  expect(view.getByTestId('ask-user-history-bubble').textContent).toContain('Plan A');
  view.unmount();

  const saved = render(<AskUserQuestionBubble message={original!} readOnly />);
  expect(saved.getByTestId('ask-user-history-bubble').textContent).toContain('Plan A');
  saved.unmount();
  makerChatStore.purgeSession(source.sessionId);
  const reopened = render(<BuddyActivityQuestionCard source={source} hostSessionId={host} reminder="Open the execution task" />);
  expect((await reopened.findByTestId('ask-user-history-bubble')).textContent).toContain('Plan A');
  expect(resolveInteraction).toHaveBeenCalledTimes(1);
});
