import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, ExternalLink, ListTree } from 'lucide-react';
import { MessageStream } from '@/components/chat/MessageStream';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { sessionComposerDraftKey } from '@/lib/sessionComposerDraftKey';
import { setPendingBotReplyQuote } from './botDmQuote';
import { mapServerMessages } from '@/lib/makerChatStore';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { BotChatQuoteProvider, type BotChatQuoteValue } from './botChatQuoteContext';
import { useTranslation } from 'react-i18next';
import { openWorkbenchTab } from '@/cindy-brain/workbenchTaskNavigation';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { SessionRouteOriginGate } from '@/features/cc-agent/SessionRouteOriginGate';
import type { TabKindBodyProps } from '@/features/right-sidebar/types';
import { openDispatchedTaskTab } from '@/features/right-sidebar/lib/openDispatchedTaskTab';
import { toast } from '@/lib/toast';
import { workbenchLinkTarget } from '../../../shared/buildrWorkbenchReference';
import type { BuddyActivityPhase, BuddyActivityView } from '../../../shared/buddyActivity';
import { AgentBotCloseoutProgress, agentBotActivityPhase, useAgentBotActivityActions } from './AgentBotActivityWorkspace';
import { setAgentBotActivityTarget } from './agentBotActivityTarget';
import { formatTopicTabTitle, type DmThreadTabState } from './botGroupSidebarSession';
import { useAgentBotActivities } from './useAgentBotActivities';

function sessionPriority(phase: BuddyActivityPhase): number {
  if (phase === 'waiting') return 0;
  if (phase === 'failed') return 2;
  return 1;
}

export function partitionExecutionSessions(projects: readonly BuddyActivityView[]): {
  activeSessions: BuddyActivityView[];
  completedSessions: BuddyActivityView[];
} {
  const activeWithIndex: { item: BuddyActivityView; index: number }[] = [];
  const completedSessions: BuddyActivityView[] = [];
  projects.forEach((item, index) => {
    if (item.phase === 'completed') completedSessions.push(item);
    else activeWithIndex.push({ item, index });
  });
  activeWithIndex.sort((a, b) =>
    sessionPriority(a.item.phase) - sessionPriority(b.item.phase) || a.index - b.index);
  return {
    activeSessions: activeWithIndex.map(entry => entry.item),
    completedSessions,
  };
}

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
  const { rows, failed, retry, loadMore, loadingMore } = useAgentBotActivities(
    state.botId, state.rootSessionId, state.rootClientId, visible, true,
  );
  const [expandedRoot, setExpandedRoot] = useState<string>();
  const [sessionsOpenRoot, setSessionsOpenRoot] = useState<string>();
  const activity = rows?.[0];
  const activityActions = useAgentBotActivityActions(state.rootSessionId, retry);
  const title = formatTopicTabTitle(activity?.title);
  const completedExpanded = expandedRoot !== undefined && expandedRoot === activity?.rootId;
  const conversation = useMemo(() => mapServerMessages(activity?.transcript?.messages ?? []), [activity?.transcript?.messages]);
  const quoteContext = useMemo<BotChatQuoteValue>(() => {
    const messages = new Map(conversation.map(message => [message.clientId, message]));
    return {
      sessionId: activity?.sessionId ?? state.rootSessionId,
      messageSessionId: state.rootSessionId,
      names: { owner: t('bots.dmThread.you'), companion: activity?.transcript?.companionName ?? '' },
      getMessage: id => messages.get(id),
      showReplyTargets: true,
      isFirstReplyFor: (id, target) => conversation.findLast(row => row.replyToClientId === target)?.clientId === id,
      quote: quote => {
        if (!activity?.canSupplement) return;
        setPendingBotReplyQuote(sessionComposerDraftKey(state.rootSessionId, null),
          { ...quote, activityRootId: activity.rootId });
        setAgentBotActivityTarget(state.rootSessionId, activity.rootId, activity.title || t('bots.activity.title'));
      },
      locate: id => requestChatTaskFocus(state.rootSessionId, id),
    };
  }, [activity, conversation, state.rootSessionId, t]);
  useEffect(() => {
    if (visible && title && title !== state.title) ctx.patchState({ title });
  }, [ctx, state.title, title, visible]);
  useEffect(() => {
    setSessionsOpenRoot(undefined);
    setExpandedRoot(undefined);
  }, [state.rootClientId, state.rootSessionId, visible]);
  if (!visible) return null;
  if (!activity) return <div className="px-4 py-3 text-13 text-[var(--text-secondary)]" role="status">
    {t(failed ? 'bots.activity.loadFailed' : rows ? 'bots.dmThread.rootUnavailable' : 'bots.activity.loading')}
    {failed && <button type="button" className="ml-2 underline" onClick={retry}>{t('bots.activity.retry')}</button>}
  </div>;

  const { activeSessions, completedSessions } = partitionExecutionSessions(activity.projects);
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
    const kind = project.kind ?? 'project';
    return (
      <div
        key={project.id}
        data-execution-session={project.id}
        data-execution-kind={kind}
        data-execution-phase={project.phase}
        className="flex min-w-0 items-start gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1.5"
      >
        <button
          type="button"
          disabled={!project.sessionId}
          className="min-w-0 flex-1 rounded-lg px-1.5 py-0.5 text-left hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          onClick={() => {
            if (project.sessionId) void openDispatchedTaskTab(project.sessionId)
              .catch(() => toast.error(t('bots.dmThread.openFailed')));
          }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {projectLabel && (
              <span
                className="max-w-[120px] shrink-0 truncate rounded-lg bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 text-[var(--text-secondary)]"
                title={project.projectPath ?? projectLabel}
              >
                {projectLabel}
              </span>
            )}
            <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
              {t(`bots.activity.kind.${kind}`)}
            </span>
            <span className="min-w-0 flex-1 truncate text-12 font-medium text-[var(--text-primary)]" title={project.title}>
              {project.title || t('bots.activity.openSession')}
            </span>
            <span className="shrink-0 text-11 text-[var(--text-secondary)]">
              {t(`bots.activity.phase.${project.phase}`)}
            </span>
          </div>
          {project.progress && (
            <p className="mt-0.5 truncate text-11 text-[var(--text-secondary)]" title={project.progress}>
              {project.progress}
            </p>
          )}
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

  const archived = activity.archivedAt !== undefined;
  const canClose = !archived && activity.canSupplement && (activity.state === 'completed' || activity.state === 'failed');
  return <div className="flex h-full min-h-0 flex-col" data-agent-activity-process={activity.rootId}>
    <div className="grid h-10 shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1fr)] items-center border-b border-[var(--border-default)] px-2">
      <p role="status" className="min-w-0 truncate px-1 text-12 text-[var(--text-secondary)]">
        {t(`bots.activity.phase.${agentBotActivityPhase[activity.state]}`)}
      </p>
      <h2 className="min-w-0 truncate text-center text-13 font-medium" title={activity.title || t('bots.activity.title')}>
        {activity.title || t('bots.activity.title')}
      </h2>
      {activity.projects.length > 0 && <Popover open={sessionsOpenRoot === activity.rootId}
        onOpenChange={open => setSessionsOpenRoot(open ? activity.rootId : undefined)}>
        <PopoverTrigger asChild>
          <button type="button" aria-label={t('bots.activity.executionSessions')} title={t('bots.activity.executionSessions')}
            className="grid size-8 place-items-center justify-self-end rounded-lg text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
            <ListTree size={16} aria-hidden />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" aria-label={t('bots.activity.executionSessions')}
          className="w-[min(23rem,var(--radix-popover-content-available-width))] border-[var(--border-default)] p-2">
          <div className="flex max-h-[min(24rem,calc(var(--radix-popover-content-available-height)-1rem))] flex-col gap-1 overflow-y-auto">
            {activeSessions.map(renderExecutionRow)}
            {completedSessions.length > 0 && (
              <>
                <button
                  type="button"
                  aria-expanded={completedExpanded}
                  onClick={() => setExpandedRoot(completedExpanded ? undefined : activity.rootId)}
                  className="flex min-h-7 w-full items-center gap-1.5 rounded-lg px-2 text-left text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <ChevronRight
                    size={12}
                    aria-hidden
                    className={completedExpanded ? 'shrink-0 rotate-90 transition-transform duration-150' : 'shrink-0 transition-transform duration-150'}
                  />
                  <span className="tabular-nums">{t('bots.activity.completedSessions', { count: completedSessions.length })}</span>
                </button>
                {completedExpanded && completedSessions.map(renderExecutionRow)}
              </>
            )}
          </div>
        </PopoverContent>
      </Popover>}
    </div>
    <div className="min-h-0 flex-1">
      {activity.sessionId ? (
        <SessionRouteOriginGate sessionId={activity.sessionId} ownsWindowRoute={false} explicitDeviceId="local">
          <CCAgentSessionView key={activity.sessionId} sessionIdProp={activity.sessionId} compact compactToolbar
            activityProcess hideRuntimeControls disableAutofocus navigationMode="sidebar-embedded"
            activityTranscript={{ messages: conversation, quoteContext, hasMore: Boolean(activity.transcript?.next),
              loadingMore, loadMore }}
            sidebarTargetSessionId={state.rootSessionId} searchJumpProp={null} />
        </SessionRouteOriginGate>
      ) : (
        <BotChatQuoteProvider value={quoteContext}>
          <MessageStream key={activity.rootId} sessionId={state.rootSessionId}
            ownerDeviceId={null} workingDir="" messages={conversation} historyLoaded
            readOnly agentBotTimeline showLiveWorkPreview={false} hasMoreMessages={Boolean(activity.transcript?.next)}
            isLoadingMore={loadingMore} onLoadMore={loadMore} />
        </BotChatQuoteProvider>
      )}
    </div>
    <AgentBotCloseoutProgress item={activity} working={activityActions.pending === activity.rootId} />
    {(activity.canSupplement || failed) && <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--border-default)] px-2 py-1">
      {activity.canSupplement && <button type="button"
        className="min-h-8 rounded-lg px-2 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        onClick={() => setAgentBotActivityTarget(state.rootSessionId, activity.rootId, activity.title || t('bots.activity.title'))}>
        {t('bots.duplex.supplementHere')}
      </button>}
      {failed && <button type="button" className="underline" onClick={retry}>{t('bots.activity.retry')}</button>}
      {(archived || canClose) && <button type="button" disabled={Boolean(activityActions.pending)}
        className="ml-auto min-h-8 rounded-lg px-2 text-12 text-[var(--text-secondary)] enabled:hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)]"
        onClick={() => void activityActions.change(activity, archived ? 'restore' : 'archive')}>
        {t(archived ? 'bots.activity.restore' : 'bots.activity.archive')}
      </button>}
      {canClose && <button type="button" disabled={Boolean(activityActions.pending)}
        className="min-h-8 rounded-lg bg-[var(--surface-chip)] px-3 text-12 font-medium text-foreground enabled:hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)]"
        onClick={() => void activityActions.change(activity, 'closeout')}>
        {t(activity.closeout ? 'bots.activity.closeoutRetry' : 'bots.activity.closeout')}
      </button>}
    </div>}
  </div>;
}
