import { useMemo, useRef, useState } from 'react';
import { Archive, ChevronDown, MessageSquarePlus, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { Spinner } from '@/components/ui/spinner';
import { BotRelativeTimestamp } from '@/features/bots/BotRelativeTimestamp';
import { useEarlierAgentBotActivities } from '@/features/bots/AgentBotActivityWorkspace';
import { useAgentBotActivities } from '@/features/bots/useAgentBotActivities';
import { cn } from '@/lib/utils';
import { localizeSubscriptionAccountError } from '@cindy/maker-shared/error-redaction';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import {
  extractGoalProjects,
  goalBadgeClassName,
  goalHasUnreadProgress,
  goalLatestBrief,
  goalStatusLabelKey,
  goalStatusTone,
  matchesGoalBucket,
  matchesGoalFilters,
  resolveGoalStatusKind,
  UNASSIGNED_PROJECT_KEY,
  type GoalFilterBucket,
} from './agentBotGoalPresentation';
import { AgentBotGoalTaskPeek, useGoalTaskPeekController } from './AgentBotGoalTaskPeek';

const LOAD_STEP = 40;

const STATE_TABS: ReadonlyArray<{ id: GoalFilterBucket; labelKey: string }> = [
  { id: 'active', labelKey: 'bots.activity.filters.active' },
  { id: 'waiting', labelKey: 'bots.activity.needsMe' },
  { id: 'progress', labelKey: 'bots.workspace.inProgress' },
  { id: 'exception', labelKey: 'bots.activity.filters.exception' },
  { id: 'delivered', labelKey: 'bots.activity.filters.delivered' },
  { id: 'archived', labelKey: 'bots.activity.archiveHistory' },
];

function StatusLine({ failed, loading, onRetry }: { failed: boolean; loading: boolean; onRetry(): void }) {
  const { t } = useTranslation();
  if (failed) {
    return (
      <button
        type="button"
        onClick={onRetry}
        className="w-full rounded-lg px-3 py-4 text-center text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        {t('bots.activity.loadFailed')} · {t('bots.activity.retry')}
      </button>
    );
  }
  return (
    <div role="status" className="flex items-center justify-center gap-2 px-3 py-6 text-12 text-[var(--text-tertiary)]">
      {loading && <Spinner size={12} aria-hidden />}
      <span>{t(loading ? 'bots.activity.loading' : 'bots.activity.empty')}</span>
    </div>
  );
}

function GoalRow({
  item,
  selected,
  peekOpen,
  onOpen,
  onSupplement,
  onPeekEnter,
  onPeekLeave,
  onPeekTogglePin,
}: {
  item: AgentBotActivityItem;
  selected: boolean;
  peekOpen: boolean;
  onOpen(activity: AgentBotActivityItem): void;
  onSupplement?: (activity: AgentBotActivityItem) => void;
  onPeekEnter(item: AgentBotActivityItem, anchor: HTMLButtonElement): void;
  onPeekLeave(): void;
  onPeekTogglePin(item: AgentBotActivityItem, anchor: HTMLButtonElement): void;
}) {
  const { t, i18n } = useTranslation();
  const title = item.title || t('bots.activity.title');
  const kind = resolveGoalStatusKind(item);
  const projects = extractGoalProjects(item);
  const projectLabel = projects[0]?.label ?? t('bots.activity.filters.unassigned');
  const extraProjects = projects.length > 1 ? ` +${projects.length - 1}` : '';
  const count = item.executionSessionCount ?? item.projects.length;
  const rawBrief = goalLatestBrief(item);
  const brief = item.state === 'failed' && item.failureReason
    ? localizeSubscriptionAccountError(item.failureReason, t, i18n?.resolvedLanguage ?? i18n?.language) ?? rawBrief
    : rawBrief;
  const hasDot = goalHasUnreadProgress(item);
  const archived = item.archivedAt !== undefined;
  const canSupplement = !archived && item.canSupplement && Boolean(onSupplement);
  const taskButtonId = `agent-bot-goal-task-peek-${item.rootId}`;

  return (
    <div
      role="button"
      tabIndex={0}
      data-testid="agent-activity-list-row"
      data-agent-activity-root={item.rootId}
      data-agent-activity-state={item.state}
      data-agent-activity-kind={kind}
      data-agent-activity-lifecycle={item.archivedAt === undefined ? item.lifecycle?.phase : undefined}
      onClick={() => onOpen(item)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen(item);
        }
      }}
      className={cn(
        'group grid cursor-pointer grid-cols-[minmax(0,1fr)_auto_auto_auto_auto] items-center gap-x-2 gap-y-1.5 border-t border-[var(--border-default)] px-3 py-2.5 text-left transition-colors shrink-0 first:border-t-0 hover:bg-[var(--surface-hover-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] [@container(min-width:720px)]:grid-cols-[minmax(0,1fr)_12%_15%_11%_12%_10%] [@container(min-width:720px)]:gap-y-0 [@container(min-width:720px)]:px-4 [@container(min-width:720px)]:py-3',
        selected && 'bg-[var(--surface-hover-soft)] shadow-[inset_3px_0_var(--bot-unread-bg)]',
      )}
    >
      <div className="col-span-full min-w-0 [@container(min-width:720px)]:col-span-1">
        <div className="flex min-w-0 items-center gap-1.5">
          {hasDot && (
            <span
              className="size-1.5 shrink-0 rounded-full bg-[var(--bot-unread-bg)]"
              title={t('bots.activity.hasNewProgress')}
              aria-hidden
            />
          )}
          <span className="truncate text-13 font-medium leading-[1.4] text-[var(--text-primary)]" title={title}>
            {title}
          </span>
        </div>
        {brief && (
          <p className="mt-0.5 truncate text-12 leading-[1.4] text-[var(--text-secondary)]" title={brief}>
            {brief}
          </p>
        )}
      </div>

      <span
        title={projects.map(project => project.label).join('、') || projectLabel}
        className="order-1 block w-fit max-w-full truncate rounded bg-[var(--surface-chip)] px-2 py-0.5 text-11 text-[var(--text-secondary)] [@container(min-width:720px)]:order-none"
      >
        {projectLabel}{extraProjects}
      </span>

      <span
        className={cn(
          'order-2 inline-flex w-fit shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-11 font-medium [@container(min-width:720px)]:order-none',
          goalBadgeClassName(goalStatusTone(kind)),
        )}
      >
        {t(goalStatusLabelKey(kind, item))}
      </span>

      <div className="order-4 justify-self-start [@container(min-width:720px)]:order-none">
        {count > 0 ? (
          <button
            type="button"
            data-testid="agent-activity-task-count"
            aria-expanded={peekOpen}
            aria-controls={peekOpen ? taskButtonId : undefined}
            aria-label={t('bots.activity.previewExecutionTasks', { count })}
            onClick={(event) => {
              event.stopPropagation();
              onPeekTogglePin(item, event.currentTarget);
            }}
            onPointerEnter={(event) => {
              if (event.pointerType === 'touch') return;
              onPeekEnter(item, event.currentTarget);
            }}
            onPointerLeave={onPeekLeave}
            className={cn(
              'inline-flex h-7 min-w-10 items-center justify-center gap-0.5 rounded-lg px-2 text-12 font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              peekOpen
                ? 'bg-[var(--bot-unread-bg)] text-[var(--accent-pure-cta-fg)]'
                : 'bg-[var(--surface-chip)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]',
            )}
          >
            <span>{count}</span>
            <ChevronDown size={12} aria-hidden />
          </button>
        ) : (
          <span className="px-2 text-12 tabular-nums text-[var(--text-tertiary)]">0</span>
        )}
      </div>

      <span className="order-5 justify-self-end whitespace-nowrap text-12 tabular-nums text-[var(--text-tertiary)] [@container(min-width:720px)]:order-none [@container(min-width:720px)]:justify-self-start">
        <BotRelativeTimestamp timestampAt={item.updatedAt} working={item.state === 'running'} />
      </span>

      <div className="order-6 justify-self-end [@container(min-width:720px)]:order-none [@container(min-width:720px)]:justify-self-start">
        {canSupplement && (
          <button
            type="button"
            data-testid="agent-activity-supplement"
            aria-label={t('bots.duplex.supplementInMain')}
            title={t('bots.duplex.supplementInMain')}
            onClick={(event) => {
              event.stopPropagation();
              onSupplement?.(item);
            }}
            className="inline-flex h-7 items-center gap-1 rounded-lg px-1.5 text-12 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            <MessageSquarePlus size={14} aria-hidden />
            <span className="hidden [@container(min-width:860px)]:inline">{t('bots.activity.actions.supplementShort')}</span>
          </button>
        )}
      </div>
    </div>
  );
}

export function useAgentBotGoalList(botId: string, sessionId: string, enabled: boolean) {
  const activities = useAgentBotActivities(botId, sessionId, undefined, enabled);
  const history = useEarlierAgentBotActivities(sessionId, activities.rows ?? []);
  const archived = useAgentBotActivities(botId, sessionId, undefined, enabled, false, true);
  const archivedHistory = useEarlierAgentBotActivities(sessionId, archived.rows ?? [], true);

  const allItems = useMemo(() => {
    const map = new Map<string, AgentBotActivityItem>();
    for (const item of history.items) map.set(item.rootId, item);
    for (const item of archivedHistory.items) {
      if (!map.has(item.rootId)) map.set(item.rootId, item);
    }
    return [...map.values()];
  }, [archivedHistory.items, history.items]);

  return { activities, history, archived, archivedHistory, allItems };
}

interface GoalListProps {
  botId: string;
  sessionId: string;
  enabled: boolean;
  selectedGoalId?: string | null;
  onOpen(activity: AgentBotActivityItem): void;
  onOpenTask?: (taskSessionId: string, activity: AgentBotActivityItem) => void;
  onSupplement?: (activity: AgentBotActivityItem) => void;
  onNewGoal?: () => void;
}

export function AgentBotActivityListPage(props: GoalListProps) {
  const list = useAgentBotGoalList(props.botId, props.sessionId, props.enabled);
  return <AgentBotGoalList {...props} list={list} />;
}

export function AgentBotGoalList({
  list,
  enabled,
  selectedGoalId = null,
  onOpen,
  onOpenTask,
  onSupplement,
  onNewGoal,
}: GoalListProps & { list: ReturnType<typeof useAgentBotGoalList> }) {
  const { activities, history, archived, archivedHistory, allItems } = list;
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [project, setProject] = useState('');
  const [bucket, setBucket] = useState<GoalFilterBucket>('active');
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const peekController = useGoalTaskPeekController(tableScrollRef);

  const projectOptions = useMemo(() => {
    const map = new Map<string, string>();
    let hasUnassigned = false;
    for (const item of allItems) {
      const refs = extractGoalProjects(item);
      if (refs.length === 0) hasUnassigned = true;
      for (const ref of refs) {
        if (!map.has(ref.key)) map.set(ref.key, ref.label);
      }
    }
    const list = [...map.entries()].map(([key, label]) => ({ key, label }));
    if (hasUnassigned) {
      list.push({ key: UNASSIGNED_PROJECT_KEY, label: t('bots.activity.filters.unassigned') });
    }
    return list;
  }, [allItems, t]);

  const itemsMatchingQueryAndBucket = useMemo(
    () => allItems.filter(item => matchesGoalBucket(item, bucket) && matchesGoalFilters(item, { project: '', query })),
    [allItems, bucket, query],
  );

  const itemsMatchingQueryAndProject = useMemo(
    () => allItems.filter(item => matchesGoalFilters(item, { project, query })),
    [allItems, project, query],
  );

  const visibleRows = useMemo(
    () => allItems
      .filter(item => matchesGoalBucket(item, bucket) && matchesGoalFilters(item, { project, query }))
      .sort((left, right) => {
        const leftTime = bucket === 'archived' ? (left.archivedAt ?? left.updatedAt) : left.updatedAt;
        const rightTime = bucket === 'archived' ? (right.archivedAt ?? right.updatedAt) : right.updatedAt;
        return rightTime - leftTime;
      }),
    [allItems, bucket, project, query],
  );

  const hasFilters = Boolean(project || query.trim() || bucket !== 'active');
  const activeCount = itemsMatchingQueryAndProject.filter(item => matchesGoalBucket(item, 'active')).length;
  const isArchivedBucket = bucket === 'archived';
  const showRetryOrEmpty = visibleRows.length === 0;
  const bucketFailed = isArchivedBucket ? Boolean(archived.failed) : Boolean(activities.failed);
  const bucketLoading = isArchivedBucket
    ? enabled && !archived.rows && !archived.failed
    : enabled && !activities.rows && !activities.failed;
  const bucketLoaded = isArchivedBucket ? Boolean(archived.rows) : Boolean(activities.rows);
  const canLoadMore = isArchivedBucket ? archivedHistory.canLoad : history.canLoad;
  const loadingMore = isArchivedBucket ? archivedHistory.loading : history.loading;

  const isFiltered = Boolean(project || query.trim());
  const formatCount = (count: number, tabId: GoalFilterBucket) => {
    if (tabId === 'archived') return String(isFiltered ? count : archived.archivedTotal ?? 0);
    const more = history.canLoad;
    return more && count > 0 ? `${count}+` : String(count);
  };

  return (
    <div
      data-testid="agent-activity-list-page"
      className="flex h-full min-h-0 w-full flex-col bg-[var(--surface)] [container-type:inline-size]"
    >
      <div className="shrink-0 px-3 pt-3 [@container(min-width:720px)]:px-5 [@container(min-width:720px)]:pt-4">
        <div className="flex items-center gap-2">
          <h2 className="text-16 font-semibold leading-[1.3] text-[var(--text-primary)] [@container(min-width:720px)]:text-18">
            {t('bots.activity.title')}
          </h2>
          <span className="flex-1" />
          {onNewGoal && (
            <Button variant="primary" size="xs" compact onClick={onNewGoal} data-testid="agent-activity-new-goal">
              <Plus size={13} aria-hidden />
              <span>{t('bots.activity.actions.newGoal')}</span>
            </Button>
          )}
        </div>

        {(projectOptions.length > 0 || project) && (
          <div
            role="group"
            aria-label={t('bots.activity.allProjects')}
            data-testid="agent-activity-project-filters"
            className="mt-2.5 flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <button
              type="button"
              data-project-filter=""
              aria-pressed={!project}
              onClick={() => setProject('')}
              className={cn(
                'inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 text-12 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                !project
                  ? 'border-[var(--border-default)] bg-[var(--surface-chip)] font-semibold text-[var(--text-primary)]'
                  : 'border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <span>{t('bots.activity.filters.all')}</span>
              <span className="tabular-nums text-[var(--text-tertiary)]">{itemsMatchingQueryAndBucket.length}</span>
            </button>
            {projectOptions.map(option => {
              const count = itemsMatchingQueryAndBucket.filter(item =>
                matchesGoalFilters(item, { project: option.key, query: '' }),
              ).length;
              const isSelected = project === option.key;
              return (
                <button
                  key={option.key}
                  type="button"
                  data-project-filter={option.key}
                  aria-pressed={isSelected}
                  onClick={() => setProject(isSelected ? '' : option.key)}
                  className={cn(
                    'inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 text-12 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    isSelected
                      ? 'border-[var(--border-default)] bg-[var(--surface-chip)] font-semibold text-[var(--text-primary)]'
                      : 'border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span className="max-w-[140px] truncate">{option.label}</span>
                  <span className="tabular-nums text-[var(--text-tertiary)]">{count}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="mt-2.5">
          <SearchInput
            value={query}
            onChange={setQuery}
            onClear={() => setQuery('')}
            placeholder={t('bots.activity.searchPlaceholder')}
            aria-label={t('bots.activity.search')}
          />
        </div>

        <div
          role="tablist"
          aria-label={t('bots.activity.filters.stateLabel')}
          data-testid="agent-activity-state-filters"
          className="mt-2 flex items-center gap-4 overflow-x-auto border-b border-[var(--border-default)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [@container(min-width:720px)]:gap-5"
        >
          {STATE_TABS.map(tab => {
            const count = itemsMatchingQueryAndProject.filter(item => matchesGoalBucket(item, tab.id)).length;
            const isSelected = bucket === tab.id;
            const isArchivedTab = tab.id === 'archived';
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                data-testid={`agent-activity-filter-${tab.id}`}
                onClick={() => setBucket(tab.id)}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1 whitespace-nowrap border-b-2 pb-2 pt-2 text-12 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
                  isArchivedTab && 'ml-auto',
                  isSelected
                    ? 'border-[var(--text-primary)] font-semibold text-[var(--text-primary)]'
                    : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                {isArchivedTab && <Archive size={13} aria-hidden />}
                <span>{t(tab.labelKey)}</span>
                <span className="tabular-nums text-[var(--text-tertiary)]">{formatCount(count, tab.id)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="min-h-0 flex-1 px-3 pb-2 pt-2.5 [@container(min-width:720px)]:px-5">
        <div
          ref={tableScrollRef}
          className="flex h-full min-h-0 flex-col overflow-y-auto overscroll-contain rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
        >
          {visibleRows.length > 0 && (
            <div className="sticky top-0 z-raised hidden h-9 shrink-0 grid-cols-[minmax(0,1fr)_12%_15%_11%_12%_10%] items-center gap-x-2 border-b border-[var(--border-default)] bg-[var(--surface)] px-4 text-12 text-[var(--text-secondary)] [@container(min-width:720px)]:grid">
              <span>{t('bots.activity.columns.goalAndProgress')}</span>
              <span>{t('bots.activity.columns.project')}</span>
              <span>{t('bots.activity.columns.status')}</span>
              <span>{t('bots.activity.executionSessions')}</span>
              <span>{t('bots.activity.columns.updated')}</span>
              <span className="hidden [@container(min-width:860px)]:inline">{t('bots.activity.columns.action')}</span>
            </div>
          )}

          {visibleRows.map(item => (
            <GoalRow
              key={item.rootId}
              item={item}
              selected={selectedGoalId === item.rootId}
              peekOpen={peekController.peek?.item.rootId === item.rootId}
              onOpen={onOpen}
              onSupplement={onSupplement}
              onPeekEnter={(goal, anchor) => peekController.open(goal, anchor, false)}
              onPeekLeave={() => peekController.scheduleClose()}
              onPeekTogglePin={(goal, anchor) => peekController.togglePin(goal, anchor)}
            />
          ))}

          {showRetryOrEmpty && (
            bucketLoaded && !bucketFailed && hasFilters ? (
              <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center">
                <p role="status" className="text-12 text-[var(--text-secondary)]">{t('bots.activity.noMatch')}</p>
                <button
                  type="button"
                  onClick={() => {
                    setProject('');
                    setQuery('');
                    setBucket('active');
                  }}
                  className="rounded-lg px-2 py-1 text-12 font-medium text-[var(--text-primary)] underline decoration-[var(--border-default)] underline-offset-2 hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  {t('bots.activity.filters.clear')}
                </button>
              </div>
            ) : (
              <StatusLine
                failed={bucketFailed}
                loading={bucketLoading}
                onRetry={isArchivedBucket ? archived.retry : activities.retry}
              />
            )
          )}

          {canLoadMore && (
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => {
                if (isArchivedBucket) void archivedHistory.loadOlder(archivedHistory.items.length + LOAD_STEP);
                else void history.loadOlder(history.finished.length + LOAD_STEP);
              }}
              className="mx-auto my-2 flex min-h-8 shrink-0 items-center rounded-full px-3 text-12 text-[var(--text-secondary)] enabled:hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)]"
            >
              {t(loadingMore ? 'bots.activity.loading' : 'bots.glance.showMore')}
            </button>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between px-3 pb-2.5 text-11 text-[var(--text-tertiary)] [@container(min-width:720px)]:px-5">
        <span className="tabular-nums">
          {t('bots.activity.totalGoals', { count: visibleRows.length })}
          {activeCount > 0 && bucket !== 'active' ? ` · ${t('bots.activity.activeSummary', { count: activeCount })}` : ''}
        </span>
        <span className="hidden items-center gap-1.5 [@container(min-width:720px)]:inline-flex">
          <span className="size-1.5 rounded-full bg-[var(--bot-unread-bg)]" aria-hidden />
          <span>{t('bots.activity.footerHint')}</span>
        </span>
      </div>

      <AgentBotGoalTaskPeek
        peek={peekController.peek}
        peekRef={peekController.peekRef}
        onPointerEnter={() => peekController.clearTimer()}
        onPointerLeave={() => peekController.scheduleClose()}
        onFocusCapture={() => peekController.clearTimer()}
        onClose={returnFocus => peekController.close(returnFocus)}
        onOpenTask={(taskSessionId, goal) => {
          if (onOpenTask) onOpenTask(taskSessionId, goal);
          else onOpen(goal);
        }}
      />
    </div>
  );
}
