import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { AskUserQuestionPrompt } from '@/components/new-chat/AskUserQuestionPrompt';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { makerChatStore, mapServerMessages, type AskUserDraft, type AskUserViewerState, type ChatMessage } from '@/lib/makerChatStore';
import { aroundMessagesByClientIdFor, isRemoteSessionSticky } from '@/lib/makerTransport';
import * as sessionService from '@/lib/sessionService';
import { AskUserQuestionBubble } from './AskUserQuestionBubble';
import { MarkdownRenderer } from './MarkdownRenderer';
import { SessionLinkChip } from './SessionLinkChip';
import type { BuddyActivityQuestionSource } from '../../../shared/buddyActivity';

export function BuddyActivityQuestionCard({ source, hostSessionId, reminder }: {
  source: BuddyActivityQuestionSource;
  hostSessionId: string;
  reminder: string;
}) {
  const { t } = useTranslation();
  const { sessionId, messageClientId, requestId, taskLink } = source;
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const subscribe = useCallback((listener: () => void) => makerChatStore.subscribe(sessionId, listener), [sessionId]);
  const getSnapshot = useCallback(() => makerChatStore.getSnapshot(sessionId), [sessionId]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [history, setHistory] = useState<{ owner: typeof owner; message: ChatMessage }>();
  const [files, setFiles] = useState<{ owner: typeof owner; workingDir: string; remoteHostId: string | null }>();
  const [draft, setDraft] = useState<{ owner: typeof owner; value: AskUserDraft | null }>();
  const [viewerState, setViewerState] = useState<AskUserViewerState>('expanded');
  const live = state.messages.find(message => message.role === 'ask_user'
    && message.clientId === messageClientId && message.askUserRequestId === requestId);
  const pending = (state.pendingAskUserQueue ?? (state.pendingAskUser ? [state.pendingAskUser] : []))
    .find(question => question.requestId === requestId && question.persistId === messageClientId);

  const isPending = Boolean(pending);
  const updateDraft = useCallback((value: AskUserDraft | null) => {
    if (owner !== getDataOwnerGeneration()) return;
    setDraft({ owner, value });
    if (value?.started && pending && !isRemoteSessionSticky(sessionId)) {
      makerChatStore.snoozeAskUserQuestion(sessionId, pending);
    }
  }, [owner, pending, sessionId]);

  useEffect(() => {
    if (!isPending) return;
    let current = true;
    void sessionService.get(sessionId).then(session => {
      if (current) setFiles({ owner, workingDir: session.workingDir ?? '', remoteHostId: session.remoteHostId ?? null });
    }).catch(() => {});
    return () => { current = false; };
  }, [owner, isPending, sessionId]);

  useEffect(() => {
    if (isPending) return;
    let current = true;
    void aroundMessagesByClientIdFor(sessionId, messageClientId, { radius: 0 }).then(async rows => {
      if (!current) return;
      const row = rows.find(message => message.sessionId === sessionId && message.clientId === messageClientId && message.role === 'ask_user');
      if (!row || (row.content as { status?: unknown } | null)?.status === 'pending') {
        await makerChatStore.reconcilePendingInteractions(sessionId);
      }
      const message = row && mapServerMessages([row])[0];
      if (current && message?.askUserRequestId === requestId) setHistory({ owner, message });
    }).catch(() => {});
    return () => { current = false; };
  }, [owner, sessionId, messageClientId, requestId, isPending]);

  const settled = live?.askUserStatus === 'answered' || live?.askUserStatus === 'expired' ? live
    : history?.owner === owner ? history.message : undefined;
  if (!pending && !settled) {
    return <MarkdownRenderer content={reminder} workingDir="" currentSessionId={hostSessionId} dispatchDecisionNotice />;
  }

  const fileContext = files?.owner === owner ? files : undefined;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="buddy-activity-question">
      <div className="self-start">
        <SessionLinkChip href={taskLink} hostSessionId={hostSessionId} dispatchNoticeSessionId={hostSessionId} label={t('chat.botTaskLetter.openTask')} />
      </div>
      {pending ? (
        <AskUserQuestionPrompt
          sessionId={sessionId}
          workingDir={fileContext?.workingDir}
          remoteHostId={fileContext?.remoteHostId}
          keyboardShortcutsEnabled={false}
          captureWindowPaste={false}
          allowImageAttachments={fileContext?.remoteHostId === null}
          pending={pending}
          onAnswer={(id, answers, options) => {
            if (id === requestId && owner === getDataOwnerGeneration() && !isRemoteSessionSticky(sessionId)) {
              makerChatStore.answerUserQuestion(sessionId, requestId, answers, options);
            }
          }}
          viewerState={viewerState}
          onViewerStateChange={setViewerState}
          draft={draft?.owner === owner ? draft.value : null}
          onDraftChange={updateDraft}
        />
      ) : settled && <AskUserQuestionBubble message={settled} readOnly />}
    </div>
  );
}
