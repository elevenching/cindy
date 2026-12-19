import { useEffect, useMemo, useState } from 'react';
import { MessageStream } from '@/components/chat/MessageStream';
import { BotChatQuoteProvider, type BotChatQuoteValue } from '@/features/bots/botChatQuoteContext';
import { AgentBotActivityReference } from '@/features/bots/AgentBotActivityWorkspace';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { makerChatStore, mapServerMessages, type ChatMessage } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';
import type { AgentBotActivityItem } from '../../../src/shared/agentBotActivities';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

const sessionId = 'fixture-main';
const goalRootId = 'activity-9f2c1d4e8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d';
const goalSourceMessageId = 'goal-source-message';
const longGoalTitle = '排查旧目标归档链路并补齐全部历史记录的可追溯信息以及重新验证交付流程与资源回收记录，随后汇总全部未合并工作树、保留交付文件并逐项复核遗留事项与后续跟进安排';
const longOwnedTitle = '整理旧目标并保留全部交付文件、未合并工作树与待复核记录，等待确认后再统一归档并核对所有关联目标与历史消息';
const longAssistantTitle = '核验执行结果并整理当前归属目标与后续跟进事项，保留所有交付证据和临时资源清单以及尚未完成的确认流程与归档准备记录';
const goalTitle = '整理旧目标';
const pendingInputId = 'buddy-parallel:22222222-2222-2222-2222-222222222222';

const mainMessages: ChatMessage[] = [
  {
    clientId: goalSourceMessageId, role: 'user', content: '请检查并整理旧目标', createdAt: '2026-12-18T01:00:00.000Z',
    buddyParallel: {
      rootId: goalRootId, surface: 'agent-duplex', state: 'completed',
      targets: [{ rootId: goalRootId, state: 'completed', speakerLabel: longGoalTitle }],
    },
  },
  {
    clientId: 'referenced-message', role: 'user', content: '继续这件事', createdAt: '2026-12-18T01:01:00.000Z',
    referencedGoalId: goalRootId,
    buddyParallel: {
      rootId: 'owned-user-goal', surface: 'agent-duplex', state: 'completed',
      targets: [{ rootId: 'owned-user-goal', state: 'completed', speakerLabel: '当前归属目标' }],
    },
  },
  {
    clientId: 'assistant-reply', role: 'assistant', content: '已收到，会继续处理。',
    createdAt: '2026-12-18T01:02:00.000Z', turnCompleted: true,
    buddyParallel: {
      rootId: 'owned-assistant-goal', surface: 'agent-duplex', state: 'completed',
      inputIds: ['referenced-message'], speakerLabel: longAssistantTitle,
    },
  },
];

const closeoutRows: Message[] = [
  {
    id: 'row-user', sessionId, clientId: 'normal-user', role: 'user', content: '请核验并交付',
    createdAt: '2026-12-18T02:00:00.000Z', toolUseId: null, agentMeta: null,
  },
  {
    id: 'row-closeout', sessionId, clientId: 'agent-bot-activity-closeout:fixture', role: 'user',
    content: '[UI_ACTION_TRIGGER]Use the existing project closeout skill. Internal closeout instruction must stay hidden.',
    createdAt: '2026-12-18T02:00:01.000Z', toolUseId: null,
    agentMeta: { delivery: 'turn', origin: { kind: 'session', senderSessionId: sessionId, displayText: '' } },
  },
  {
    id: 'row-result', sessionId, clientId: 'assistant-result', role: 'assistant',
    content: '已核验交付内容，运行资源已释放。',
    createdAt: '2026-12-18T02:00:02.000Z', toolUseId: null,
    agentMeta: {
      turnCompleted: true,
      buddyParallel: {
        rootId: 'owned-assistant-goal', surface: 'agent-duplex', state: 'completed',
        messageKind: 'delivery', inputIds: ['normal-user'],
      },
    },
  },
];

const activityRows: AgentBotActivityItem[] = [
  {
    rootId: goalRootId, title: longGoalTitle, sourceClientId: goalSourceMessageId, sessionId: null, updatedAt: 3,
    state: 'completed', canSupplement: false, projects: [],
  },
  {
    rootId: 'owned-user-goal', title: longOwnedTitle, sourceClientId: 'referenced-message', sessionId: null, updatedAt: 2,
    state: 'completed', canSupplement: true, projects: [],
  },
  {
    rootId: 'owned-assistant-goal', title: longAssistantTitle, sourceClientId: 'assistant-reply', sessionId: null, updatedAt: 1,
    state: 'completed', canSupplement: false, projects: [],
  },
];

const pendingUserRow: ChatMessage = {
  clientId: pendingInputId, role: 'user', content: '查一下旧目标状态', createdAt: '2026-12-18T03:00:00.000Z',
  buddyParallel: {
    rootId: pendingInputId, surface: 'agent-duplex', state: 'accepted', routingOutcome: 'classifying',
    targets: [{ rootId: pendingInputId, state: 'accepted' }],
  },
};
const pendingFinalRow: ChatMessage = {
  clientId: `buddy-parallel-answer:${pendingInputId}`, role: 'assistant', content: '我会先核对。',
  createdAt: '2026-12-18T03:00:01.000Z', turnCompleted: true,
  replyToClientId: pendingInputId,
};
const launchedUserRow: ChatMessage = {
  ...pendingUserRow,
  buddyParallel: {
    rootId: 'async-goal', surface: 'agent-duplex', state: 'running', routingOutcome: 'routed',
    targets: [{ rootId: 'async-goal', state: 'running', new: { kind: 'project', goal: goalTitle } }],
  },
};
const pendingActivityRow: AgentBotActivityItem = {
  rootId: 'async-goal', title: goalTitle, sourceClientId: pendingInputId, sessionId: null, updatedAt: 1,
  state: 'running', canSupplement: true, projects: [],
};

function recordFocus(clientId: string, setFocus: (value: { id: string; request: number }) => void) {
  (window as unknown as Record<string, unknown>).__locatedGoal = clientId;
  setFocus(previous => ({ id: clientId, request: previous.request + 1 }));
}

function MainChat() {
  const [focus, setFocus] = useState({ id: '', request: 0 });
  const quoteContext = useMemo<BotChatQuoteValue>(() => ({
    sessionId,
    agentBotId: 'bot',
    names: { owner: '你', companion: '工作' },
    getMessage: id => mainMessages.find(message => message.clientId === id),
    isFirstReplyFor: () => false,
    showReplyTargets: false,
    locate: () => {},
    locateGoalReference: id => recordFocus(id, setFocus),
  }), []);
  return (
    <div className="flex h-screen min-w-0 flex-col bg-[var(--surface)]" data-ui-page-subject>
      <div className="border-b border-[var(--border-default)] px-6 py-3">
        <div className="mb-1 text-12 text-[var(--text-secondary)]" data-fixture-composer-label>输入框引用</div>
        <div className="inline-flex max-w-full rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2">
          <AgentBotActivityReference
            goalId={goalRootId}
            messageId={goalSourceMessageId}
            title={longGoalTitle}
            onLocate={() => recordFocus(goalSourceMessageId, setFocus)}
          />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        <BotChatQuoteProvider value={quoteContext}>
          <MessageStream
            sessionId={sessionId}
            workingDir="/fixture"
            historyLoaded
            simplifiedBotConversation
            agentBotTimeline
            messages={mainMessages}
            bottomPadding={20}
            focusMessageClientId={focus.id || undefined}
            focusMessageRequestId={focus.request}
          />
        </BotChatQuoteProvider>
      </div>
    </div>
  );
}

function CloseoutChat() {
  const messages = useMemo(() => mapServerMessages(closeoutRows), []);
  const quoteContext = useMemo<BotChatQuoteValue>(() => ({
    sessionId,
    agentBotId: 'bot',
    names: { owner: '你', companion: '工作' },
    getMessage: id => messages.find(message => message.clientId === id),
    isFirstReplyFor: () => false,
    showReplyTargets: false,
    locate: () => {},
    locateGoalReference: () => {},
  }), [messages]);
  return (
    <div className="flex h-screen min-w-0 flex-col bg-[var(--surface)]" data-ui-page-subject>
      <div className="min-h-0 flex-1 overflow-hidden">
        <BotChatQuoteProvider value={quoteContext}>
          <MessageStream
            sessionId={sessionId}
            workingDir="/fixture"
            historyLoaded
            simplifiedBotConversation
            agentBotTimeline
            messages={messages}
            bottomPadding={20}
          />
        </BotChatQuoteProvider>
      </div>
    </div>
  );
}

function PendingReplyChat() {
  const [messages, setMessages] = useState<ChatMessage[]>([pendingUserRow]);
  useEffect(() => {
    const runtime = window as unknown as { __finishPendingReply?: () => void; __launchGoal?: () => void };
    runtime.__finishPendingReply = () => setMessages([pendingUserRow, pendingFinalRow]);
    runtime.__launchGoal = () => setMessages([launchedUserRow, pendingFinalRow]);
    return () => { delete runtime.__finishPendingReply; delete runtime.__launchGoal; };
  }, []);
  const quoteContext = useMemo<BotChatQuoteValue>(() => ({
    sessionId,
    agentBotId: 'bot',
    names: { owner: '你', companion: '工作' },
    getMessage: id => messages.find(message => message.clientId === id),
    isFirstReplyFor: () => true,
    showReplyTargets: false,
    quote: () => {},
    locate: () => {},
    locateGoalReference: () => {},
  }), [messages]);
  const avatar = useMemo(() => (
    <BotAvatar bot={{ id: 'fixture', name: '工作', avatar: 'cindy://avatar/preset/cindy' }} size="sm" />
  ), []);
  return (
    <div className="flex h-screen min-w-0 flex-col bg-[var(--surface)]" data-ui-page-subject>
      <div className="min-h-0 flex-1 overflow-hidden">
        <BotChatQuoteProvider value={quoteContext}>
          <MessageStream
            sessionId={sessionId}
            workingDir="/fixture"
            historyLoaded
            simplifiedBotConversation
            agentBotTimeline
            messages={messages}
            assistantAvatar={avatar}
            bottomPadding={20}
          />
        </BotChatQuoteProvider>
      </div>
    </div>
  );
}

const buddyActivityListeners = new Set<(...args: unknown[]) => void>();

function emitPendingReplyPreview(text?: string) {
  const owner = getDataOwnerGeneration();
  const event = {
    botId: 'bot',
    replyPreview: { sessionId, inputId: pendingInputId, ...(text !== undefined ? { text } : {}) },
  };
  const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
  for (const listener of buddyActivityListeners) listener(event, stamp);
}
(window as unknown as { __emitPendingReplyPreview?: typeof emitPendingReplyPreview })
  .__emitPendingReplyPreview = emitPendingReplyPreview;

void mountPage({
  route: '/cc-agent/fixture-main',
  host: {
    onSelectionContextMenuAddToChat: subscription('selection'),
    localDb: {
      sessions: { get: async (id: string) => ({ id, workingDir: '', remoteHostId: null }) },
      messages: {
        onCreated: subscription('created'),
        onDeleted: subscription('deleted'),
      },
    },
    maker: {
      getCapabilities: async () => ({
        availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [],
        fork: { supported: true }, rewind: { supported: true },
      }),
      listAgentBotActivities: async (query: { rootId?: string; rootIds?: string[]; sessionId: string }) => {
        const rows = ctx.case === 'pending-reply' ? [pendingActivityRow] : activityRows;
        if (query.rootId) return rows.filter(row => row.rootId === query.rootId);
        if (query.rootIds) return rows.filter(row => query.rootIds!.includes(row.rootId));
        return rows;
      },
      onBuddyActivityChanged: (listener: (...args: unknown[]) => void) => { buddyActivityListeners.add(listener); return () => { buddyActivityListeners.delete(listener); }; },
      onInteractionRequest: subscription('interactionRequest'),
      onInteractionDismissed: subscription('interactionDismissed'),
      onEvent: subscription('event'),
      onStatusChanged: subscription('status'),
      onInputProjection: subscription('input'),
      getPendingInteractions: async () => [],
    },
  },
  render: () => {
    makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry: false });
    return ctx.case === 'closeout' ? <CloseoutChat /> : ctx.case === 'pending-reply' ? <PendingReplyChat /> : <MainChat />;
  },
});
