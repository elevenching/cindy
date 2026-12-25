import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AgentBotGoalDetails } from './AgentBotGoalDetails';
import { ExecutionWorkbench, executionProjectLabel } from './ExecutionPicker';
import { useSessionLinkTarget } from '@/components/chat/SessionLinkChip';
import { buildSessionDeepLink, buildSessionMessageDeepLink } from '@/lib/deepLink';
import { MessageStream } from '@/components/chat/MessageStream';
import { sessionComposerDraftKey } from '@/lib/sessionComposerDraftKey';
import { getPendingBotReplyQuote, setPendingBotReplyQuote } from './botDmQuote';
import { mapServerMessages } from '@/lib/makerChatStore';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { BotChatQuoteProvider, type BotChatQuoteValue } from './botChatQuoteContext';
import { BotAvatar } from './BotAvatar';
import type { BotChatBinding } from './botChatPresentation';
import { ensureBotProfilesLoaded, hasLoadedBotProfiles, useBotProfiles } from './botStore';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useTranslation } from 'react-i18next';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { SessionRouteOriginGate } from '@/features/cc-agent/SessionRouteOriginGate';
import type { TabKindBodyProps } from '@/features/right-sidebar/types';
import { openDispatchedTaskTab } from '@/features/right-sidebar/lib/openDispatchedTaskTab';
import { openBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { useRightSidebarHost } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import type { BuddyActivityView } from '../../../shared/buddyActivity';
import type { SidebarActivityNavigation } from '../../../shared/sidebarTabWindow';
import { useAgentBotActivityActions } from './AgentBotActivityWorkspace';
import { AgentBotActivityHeader } from './AgentBotActivityHeader';
import { AgentBotActivitySwitcher } from './AgentBotActivitySwitcher';
import { clearAgentBotActivityTargetForRoot, setAgentBotActivityTarget } from './agentBotActivityTarget';
import { formatTopicTabTitle, type DmThreadTabState } from './botGroupSidebarSession';
import { useAgentBotActivities } from './useAgentBotActivities';

export function AgentBotActivityProcess({ state, ctx, active = true, shellVisible = true, onSelectGoal, onSelectTask, onClose }: TabKindBodyProps<DmThreadTabState> & {
  onSelectGoal?: (id: string | null) => void;
  onSelectTask?: (id: string) => void;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const visible = active && shellVisible;
  const rightSidebarHost = useRightSidebarHost();
  const inIndependentSidebar = isSidebarWindow() || isSidebarTabWindow() || Boolean(rightSidebarHost?.isDetached?.());
  const openInMain = useCallback(async (target: SidebarActivityNavigation) => {
    const sent = await window.electronAPI.sidebarTabWindow?.navigateActivity?.(ctx.tabId, state.rootSessionId, target);
    if (!sent) throw new Error('Could not navigate to the activity’s main conversation');
  }, [ctx.tabId, state.rootSessionId]);
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ownerKey = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  const profiles = useBotProfiles();
  useEffect(() => {
    if (!hasLoadedBotProfiles()) void ensureBotProfilesLoaded().catch(() => undefined);
  }, [ownerKey]);
  const { rows, failed, retry, loadMore, loadingMore } = useAgentBotActivities(
    state.botId, state.rootSessionId, state.rootClientId, visible, true,
  );
  const [conversationOpen, setConversationOpen] = useState(false);
  const activityActions = useAgentBotActivityActions(state.rootSessionId, retry);
  const current = rows?.[0];
  const activity = current && activityActions.closing && activityActions.pending === current.rootId && current.archivedAt === undefined
    ? { ...current, closeoutInProgress: true } : current;
  const mainConversation = useSessionLinkTarget(buildSessionDeepLink(state.rootSessionId, { deviceId: 'local' }));
  const result = activity?.transcript?.latestResult;
  const originalMessage = useSessionLinkTarget(activity?.sourceClientId
    ? buildSessionMessageDeepLink(state.rootSessionId, activity.sourceClientId, { deviceId: 'local' }) : '');
  const resultMessage = useSessionLinkTarget(result
    ? buildSessionMessageDeepLink(result.sessionId ?? state.rootSessionId, result.clientId, { deviceId: 'local' }) : '');
  const title = formatTopicTabTitle(activity?.title);
  const profile = useMemo(() => profiles.find(candidate => candidate.id === state.botId), [profiles, state.botId]);
  const companionName = profile?.name || activity?.transcript?.companionName || '';
  const bot = useMemo(() => ({
    id: state.botId,
    templateId: profile?.templateId,
    name: companionName,
    avatar: profile?.avatar ?? null,
    avatarColor: profile?.avatarColor ?? null,
  }), [companionName, profile?.avatar, profile?.avatarColor, profile?.templateId, state.botId]);
  const fallbackAvatar = useMemo(() => bot.id ? <BotAvatar bot={bot} size="sm" /> : null, [bot]);
  const botIdentity = useMemo<BotChatBinding | undefined>(() => bot.id && activity?.sessionId
    ? { ...bot, sessionId: activity.sessionId }
    : undefined, [activity?.sessionId, bot]);
  const activityDraftKey = activity?.sessionId ? sessionComposerDraftKey(activity.sessionId, null) : undefined;
  const conversation = useMemo(() => mapServerMessages(activity?.transcript?.messages ?? []), [activity?.transcript?.messages]);
  const quoteContext = useMemo<BotChatQuoteValue>(() => {
    const messages = new Map(conversation.map(message => [message.clientId, message]));
    return {
      sessionId: activity?.sessionId ?? state.rootSessionId,
      messageSessionId: state.rootSessionId,
      names: { owner: t('bots.dmThread.you'), companion: companionName },
      getMessage: id => messages.get(id),
      showReplyTargets: true,
      isFirstAgentBotReplyFor: (id, rootId, inputId) => conversation.find(row =>
        row.role === 'assistant' && row.buddyParallel?.rootId === rootId
        && (row.buddyParallel.inputIds?.includes(inputId) ?? row.replyToClientId === inputId))?.clientId === id,
      isFirstReplyFor: (id, target) => conversation.findLast(row => row.replyToClientId === target)?.clientId === id,
      quote: activity?.canSupplement ? quote => {
        setPendingBotReplyQuote(activityDraftKey ?? sessionComposerDraftKey(state.rootSessionId, null),
          { ...quote, activityRootId: activity.rootId });
        if (!activityDraftKey) setAgentBotActivityTarget(state.rootSessionId, activity.rootId, activity.title || t('bots.activity.title'));
      } : undefined,
      locate: id => {
        if (activity?.sessionId && messages.has(id)) requestChatTaskFocus(activity.sessionId, id);
        else if (inIndependentSidebar) void openInMain({ type: 'message', messageClientId: id }).catch(() => toast.error(t('bots.dmThread.openFailed')));
        else requestChatTaskFocus(state.rootSessionId, id);
      },
      locateGoalReference: id => {
        if (inIndependentSidebar) void openInMain({ type: 'message', messageClientId: id }).catch(() => toast.error(t('bots.dmThread.openFailed')));
        else requestChatTaskFocus(state.rootSessionId, id, 'goal-reference');
      },
    };
  }, [activity, activityDraftKey, companionName, conversation, inIndependentSidebar, openInMain, state.rootSessionId, t]);
  useEffect(() => {
    if (!onSelectGoal && visible && title && title !== state.title) ctx.patchState({ title });
  }, [ctx, onSelectGoal, state.title, title, visible]);
  useEffect(() => {
    if (!activity || activity.canSupplement) return;
    clearAgentBotActivityTargetForRoot(state.rootSessionId, activity.rootId);
    if (activity.sessionId) setPendingBotReplyQuote(sessionComposerDraftKey(activity.sessionId, null), null);
    const rootDraftKey = sessionComposerDraftKey(state.rootSessionId, null);
    if (getPendingBotReplyQuote(rootDraftKey)?.activityRootId === activity.rootId) {
      setPendingBotReplyQuote(rootDraftKey, null);
    }
  }, [activity, state.rootSessionId]);
  useEffect(() => {
    setConversationOpen(false);
  }, [state.rootClientId, state.rootSessionId]);
  if (!visible) return null;
  if (!activity) return <div className="px-4 py-3 text-13 text-[var(--text-secondary)]" role="status">
    {t(failed ? 'bots.activity.loadFailed' : rows ? 'bots.dmThread.rootUnavailable' : 'bots.activity.loading')}
    {failed && <button type="button" className="ml-2 underline" onClick={retry}>{t('bots.activity.retry')}</button>}
  </div>;

  const heading = activity.title || t('bots.activity.title');
  const openMainMessage = (messageClientId: string | undefined, target: typeof originalMessage) => {
    if (!messageClientId) return;
    const opening = inIndependentSidebar ? openInMain({ type: 'message', messageClientId }) : target.openTarget(false);
    void opening.catch(() => toast.error(t('bots.dmThread.openFailed')));
  };
  const supplement = () => {
    if (inIndependentSidebar) {
      void openInMain({ type: 'supplement', activityRootId: activity.rootId }).catch(() => toast.error(t('bots.dmThread.openFailed')));
      return;
    }
    setAgentBotActivityTarget(state.rootSessionId, activity.rootId, heading);
    void mainConversation.openTarget(false).catch(() => toast.error(t('bots.dmThread.openFailed')));
  };
  const openResult = () => {
    if (!result) return;
    if (result.sessionId) {
      openTask(result.sessionId);
      requestChatTaskFocus(result.sessionId, result.clientId);
      return;
    }
    openMainMessage(result.clientId, resultMessage);
  };
  const openTask = (selectedTaskId: string) => {
    if (onSelectTask) return onSelectTask(selectedTaskId);
    const operation = isSidebarTabWindow()
      ? openInMain({ type: 'task', sessionId: selectedTaskId })
      : isSidebarWindow() || rightSidebarHost?.isDetached?.()
        ? openDispatchedTaskTab(selectedTaskId, null, undefined, { hostSessionId: state.rootSessionId })
        : openBotGlanceTab({ sessionId: state.rootSessionId, bot, selectedTaskId });
    void operation.catch(() => toast.error(t('bots.dmThread.openFailed')));
  };

  const showGoals = () => onSelectGoal ? onSelectGoal(null) : ctx.patchState({ activityList: true });
  const renderExecutionRow = (project: BuddyActivityView) => {
    const projectLabel = executionProjectLabel(project);
    const executionTitle = project.title || t('bots.activity.openSession');
    return (
      <div
        key={project.id}
        data-execution-session={project.id}
        data-execution-phase={project.phase}
        className="flex min-w-0 shrink-0 items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1.5"
      >
        <button
          type="button"
          disabled={!project.sessionId}
          className="min-w-0 flex-1 rounded-lg px-1.5 py-0.5 text-left hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          onClick={() => project.sessionId && openTask(project.sessionId)}
        >
          <span className="block truncate text-13 font-medium text-[var(--text-primary)]" title={executionTitle}>
            {executionTitle}
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary-mid)]">
            {projectLabel && <span className="min-w-0 truncate" title={project.projectPath ?? projectLabel}>{projectLabel}</span>}
            <span className="max-w-full shrink-0 truncate">
              {project.cancellation ? t(`bots.activity.cancellation.${project.cancellation}`)
                : project.waitingForWorkers ? t('bots.activity.waitingForWorkers') : t(`bots.activity.phase.${project.phase}`)}
            </span>
          </span>
          {project.progress && <span className="mt-0.5 line-clamp-2 text-12 leading-[1.55] text-[var(--text-secondary-mid)]" title={project.progress}>
            {project.progress}
          </span>}
        </button>
        {project.workbenchUrl && <ExecutionWorkbench url={project.workbenchUrl} sessionId={state.rootSessionId} />}
      </div>
    );
  };

  return <div className="flex h-full min-h-0 flex-col" data-agent-activity-process={activity.rootId}>
    <AgentBotActivityHeader activity={activity} heading={heading} pending={activityActions.pending}
      titleControl={<AgentBotActivitySwitcher botId={bot.id} botName={bot.name} sessionId={state.rootSessionId}
        currentRootId={activity.rootId} current={activity} heading={heading}
        onSelect={item => onSelectGoal ? onSelectGoal(item.rootId) : ctx.patchState({
          rootClientId: item.rootId,
          title: formatTopicTabTitle(item.title),
          activityList: undefined,
        })}
        onViewAll={showGoals} />}
      onBack={() => conversationOpen ? setConversationOpen(false) : showGoals()}
      onClose={onClose}
      onAction={action => void activityActions.change(activity, action)} onSupplement={supplement}
      onOpenSource={() => openMainMessage(activity.sourceClientId, originalMessage)}
      onOpenResult={openResult}
      onConversation={conversationOpen ? undefined : () => setConversationOpen(true)} />
    {!conversationOpen ? <AgentBotGoalDetails activity={activity} messages={conversation} sessionId={state.rootSessionId}
      loadingMore={loadingMore} loadMore={loadMore} renderSession={renderExecutionRow}
      onOpenSession={openTask} onOpenResult={result ? openResult : undefined}
      onAction={action => void activityActions.change(activity, action)}
      onSupplement={activity.canSupplement ? supplement : undefined}
      actionPending={activityActions.pending === activity.rootId || activity.closeoutInProgress}
      onConversation={() => setConversationOpen(true)}
      onOpenMessage={openMainMessage} /> : <div className="min-h-0 flex-1">
      {activity.sessionId ? (
        <SessionRouteOriginGate sessionId={activity.sessionId} ownsWindowRoute={false} explicitDeviceId="local">
          <CCAgentSessionView key={activity.sessionId} sessionIdProp={activity.sessionId} compact compactToolbar
            activityProcess disableAutofocus navigationMode="sidebar-embedded"
            readOnly={!activity.canSupplement}
            botIdentity={botIdentity}
            draftKeyProp={activityDraftKey}
            activityTranscript={{
              messages: conversation,
              quoteContext,
              hasMore: Boolean(activity.transcript?.next),
              loadingMore,
              loadMore,
              supplement: { rootSessionId: state.rootSessionId, rootId: activity.rootId, canSupplement: activity.canSupplement },
            }}
            sidebarTargetSessionId={state.rootSessionId} searchJumpProp={null} />
        </SessionRouteOriginGate>
      ) : (
        <BotChatQuoteProvider value={quoteContext}>
          <MessageStream key={activity.rootId} sessionId={state.rootSessionId}
            ownerDeviceId={null} workingDir="" messages={conversation} historyLoaded
            readOnly simplifiedBotConversation assistantAvatar={fallbackAvatar}
            agentBotActivityProcess activityScrollRootId={activity.rootId} showLiveWorkPreview hasMoreMessages={Boolean(activity.transcript?.next)}
            isLoadingMore={loadingMore} onLoadMore={loadMore} />
        </BotChatQuoteProvider>
      )}
    </div>}
    {failed && <div className="flex shrink-0 items-center gap-2 border-t border-[var(--border-default)] px-2 py-1 text-12" role="status">
      {t('bots.activity.loadFailed')}
      <button type="button" className="underline" onClick={retry}>{t('bots.activity.retry')}</button>
    </div>}
  </div>;
}
