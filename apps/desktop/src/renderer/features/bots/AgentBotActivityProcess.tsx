import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ExternalLink, ListTree } from 'lucide-react';
import { MessageStream } from '@/components/chat/MessageStream';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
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
import { openWorkbenchTab } from '@/cindy-brain/workbenchTaskNavigation';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { SessionRouteOriginGate } from '@/features/cc-agent/SessionRouteOriginGate';
import type { TabKindBodyProps } from '@/features/right-sidebar/types';
import { openDispatchedTaskTab } from '@/features/right-sidebar/lib/openDispatchedTaskTab';
import { openBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { useRightSidebarHost } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { workbenchLinkTarget } from '../../../shared/buildrWorkbenchReference';
import type { BuddyActivityView } from '../../../shared/buddyActivity';
import { useAgentBotActivityActions } from './AgentBotActivityWorkspace';
import { AgentBotActivityHeader } from './AgentBotActivityHeader';
import { clearAgentBotActivityTargetForRoot, setAgentBotActivityTarget } from './agentBotActivityTarget';
import { formatTopicTabTitle, type DmThreadTabState } from './botGroupSidebarSession';
import { useAgentBotActivities } from './useAgentBotActivities';

function executionProjectLabel(project: BuddyActivityView): string | null {
  const name = project.projectName?.trim();
  if (name) return name;
  const trimmedPath = project.projectPath?.trim().replace(/[\\/]+$/, '');
  if (!trimmedPath) return null;
  const segments = trimmedPath.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? null;
}

export function AgentBotActivityProcess({ state, ctx, active = true, shellVisible = true }: TabKindBodyProps<DmThreadTabState>) {
  const { t } = useTranslation();
  const visible = active && shellVisible;
  const rightSidebarHost = useRightSidebarHost();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ownerKey = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  const profiles = useBotProfiles();
  useEffect(() => {
    if (!hasLoadedBotProfiles()) void ensureBotProfilesLoaded().catch(() => undefined);
  }, [ownerKey]);
  const { rows, failed, retry, loadMore, loadingMore } = useAgentBotActivities(
    state.botId, state.rootSessionId, state.rootClientId, visible, true,
  );
  const [sessionsOpenRoot, setSessionsOpenRoot] = useState<string>();
  const activity = rows?.[0];
  const activityActions = useAgentBotActivityActions(state.rootSessionId, retry);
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
      locate: id => requestChatTaskFocus(activity?.sessionId && messages.has(id) ? activity.sessionId : state.rootSessionId, id),
    };
  }, [activity, activityDraftKey, companionName, conversation, state.rootSessionId, t]);
  useEffect(() => {
    if (visible && title && title !== state.title) ctx.patchState({ title });
  }, [ctx, state.title, title, visible]);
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
    setSessionsOpenRoot(undefined);
  }, [state.rootClientId, state.rootSessionId, visible]);
  if (!visible) return null;
  if (!activity) return <div className="px-4 py-3 text-13 text-[var(--text-secondary)]" role="status">
    {t(failed ? 'bots.activity.loadFailed' : rows ? 'bots.dmThread.rootUnavailable' : 'bots.activity.loading')}
    {failed && <button type="button" className="ml-2 underline" onClick={retry}>{t('bots.activity.retry')}</button>}
  </div>;

  const heading = activity.title || t('bots.activity.title');
  const handleOpenWorkbench = async (url: string) => {
    try {
      const target = workbenchLinkTarget(url);
      if (target && await openWorkbenchTab(state.rootSessionId, target).catch(() => false)) return;
      const result = await window.electronAPI.openExternal(url);
      if (result && 'success' in result && !result.success) toast.error(t('bots.activity.openFailed'));
    } catch {
      toast.error(t('bots.activity.openFailed'));
    }
  };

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
          onClick={() => {
            if (!project.sessionId) return;
            const operation = isSidebarWindow() || rightSidebarHost?.isDetached?.()
              ? openDispatchedTaskTab(project.sessionId, null, undefined, { hostSessionId: state.rootSessionId })
              : openBotGlanceTab({ sessionId: state.rootSessionId, bot, selectedTaskId: project.sessionId });
            void operation.catch(() => toast.error(t('bots.dmThread.openFailed')));
          }}
        >
          <span className="block truncate text-12 font-medium text-[var(--text-primary)]" title={executionTitle}>
            {executionTitle}
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-11 text-[var(--text-secondary)]">
            {projectLabel && <span className="min-w-0 truncate" title={project.projectPath ?? projectLabel}>{projectLabel}</span>}
            <span className="max-w-full shrink-0 truncate">
              {project.cancellation ? t(`bots.activity.cancellation.${project.cancellation}`)
                : project.waitingForWorkers ? t('bots.activity.waitingForWorkers') : t(`bots.activity.phase.${project.phase}`)}
            </span>
          </span>
        </button>
        {project.workbenchUrl && (
          <button
            type="button"
            aria-label={t('bots.activity.openWorkbench')}
            title={t('bots.activity.openWorkbench')}
            onClick={() => void handleOpenWorkbench(project.workbenchUrl!)}
            className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            <ExternalLink size={13} aria-hidden />
          </button>
        )}
      </div>
    );
  };

  return <div className="flex h-full min-h-0 flex-col" data-agent-activity-process={activity.rootId}>
    <AgentBotActivityHeader activity={activity} heading={heading} pending={activityActions.pending}
      onAction={action => void activityActions.change(activity, action)}
      executions={activity.projects.length > 0 && <Popover open={sessionsOpenRoot === activity.rootId}
        onOpenChange={open => setSessionsOpenRoot(open ? activity.rootId : undefined)}>
        <PopoverTrigger asChild>
          <button type="button" aria-label={t('bots.activity.executionSessions')} title={t('bots.activity.executionSessions')}
            className="grid size-8 shrink-0 place-items-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
            <ListTree size={16} aria-hidden />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" aria-label={t('bots.activity.executionSessions')}
          className="w-[min(23rem,var(--radix-popover-content-available-width))] border-[var(--border-default)] p-2">
          <div className="flex max-h-[min(24rem,calc(var(--radix-popover-content-available-height)-1rem))] flex-col gap-1 overflow-y-auto">
            {activity.projects.map(renderExecutionRow)}
          </div>
        </PopoverContent>
      </Popover>} />
    <div className="min-h-0 flex-1">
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
            agentBotActivityProcess showLiveWorkPreview hasMoreMessages={Boolean(activity.transcript?.next)}
            isLoadingMore={loadingMore} onLoadMore={loadMore} />
        </BotChatQuoteProvider>
      )}
    </div>
    {((!activity.sessionId && activity.canSupplement) || failed) && <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--border-default)] px-2 py-1">
      {!activity.sessionId && activity.canSupplement && <button type="button"
        className="min-h-8 rounded-lg px-2 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        onClick={() => setAgentBotActivityTarget(state.rootSessionId, activity.rootId, activity.title || t('bots.activity.title'))}>
        {t('bots.duplex.supplementHere')}
      </button>}
      {failed && <button type="button" className="underline" onClick={retry}>{t('bots.activity.retry')}</button>}
    </div>}
  </div>;
}
