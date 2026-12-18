import { MessageStream } from '@/components/chat/MessageStream';
import { BotChatQuoteProvider } from '@/features/bots/botChatQuoteContext';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { ctx, subscription, type PageDefinition } from '../../ui-page/harness';

const direct = ctx.case === 'activity-question';
const sessionId = direct ? 'activity' : 'execution';
const requestId = sessionId + '-request';
const messageClientId = sessionId + '-question';
const taskLink = 'cindy://session/' + sessionId + '?device=local';
const question = '周四的配送计划还可以调整。你想选哪个时间段？';
const request = { kind: 'ask_user_question', requestId, delivery: 'async', questions: [
  { question, options: [{ label: '周四上午' }, { label: '周四下午' }] },
] };
let answers: Record<string, string> | undefined;
const messages: ChatMessage[] = [{
  role: 'assistant', turnCompleted: true, content: '需要你处理。[打开任务](' + taskLink + ')',
  clientId: direct ? 'agent-bot-publication:notice' : 'buddy-activity:decision:notice',
  buddyActivityQuestionSource: { sessionId, requestId, messageClientId, taskLink },
  ...(direct && { replyToClientId: 'input', buddyParallel: {
    rootId: 'transport', surface: 'agent-duplex', state: 'completed', messageKind: 'question', inputIds: ['input'],
  } }),
}];

export const questionPage: PageDefinition = {
  route: '/cc-agent/main',
  host: {
    onSelectionContextMenuAddToChat: subscription('selection'),
    localDb: {
      sessions: { get: async (id: string) => ({ id, workingDir: '', remoteHostId: null }) },
      messages: {
        onCreated: subscription('created'), onDeleted: subscription('deleted'),
        aroundClientId: async (id: string, clientId: string) => id === sessionId && clientId === messageClientId
          ? [{ sessionId, clientId, role: 'ask_user', content: { ...request, status: answers ? 'answered' : 'pending', answers } }] : [],
      },
    },
    maker: {
      onBuddyActivityChanged: subscription('buddyActivityChanged'),
      listAgentBotActivities: async () => [{
        rootId: 'transport', title: '调整配送计划', state: 'waiting', sessionId, projects: [],
        updatedAt: Date.now(), canSupplement: true,
      }],
      getCapabilities: async () => ({ availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] }),
      onInteractionRequest: subscription('request'), onInteractionDismissed: subscription('dismissed'),
      onEvent: subscription('event'), onStatusChanged: subscription('status'), onInputProjection: subscription('input'),
      getPendingInteractions: async (id: string) => id === sessionId && !answers ? [{ request, persistId: messageClientId }] : [],
      resolveInteraction: async (id: string, decision: { answers: Record<string, string> }) => {
        if (id !== requestId || answers || decision.answers[question] !== '周四下午') throw new Error('Unexpected answer');
        answers = decision.answers;
        return { accepted: true };
      },
    },
  },
  render: () => {
    makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry: false });
    return <div className="flex h-screen flex-col" data-ui-page-subject>
      <BotChatQuoteProvider value={{
        sessionId: 'main', agentBotId: 'bot', names: { owner: '你', companion: '工作' },
        getMessage: clientId => ({ role: 'user', clientId, content: '运输方案提前到周四' }),
        showReplyTargets: true, isFirstReplyFor: () => true, locate: () => {},
      }}>
        <MessageStream sessionId="main" workingDir="" historyLoaded simplifiedBotConversation agentBotTimeline
          bottomPadding={20} messages={messages} />
      </BotChatQuoteProvider>
    </div>;
  },
};
