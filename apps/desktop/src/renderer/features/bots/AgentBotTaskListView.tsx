import { useMemo, useState } from 'react';
import { ChevronRight, MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SearchInput } from '@/components/ui/search-input';
import { cn } from '@/lib/utils';
import type { BuddyActivityPhase } from '../../../shared/buddyActivity';
import { goalBadgeClassName, taskPhaseTone, type GoalStatusTone } from './agentBotGoalPresentation';
import type { BotWorkspaceTaskItem } from './useBotWorkspaceData';

export type AgentBotTaskQueue = 'open' | 'done' | 'archived';

export interface AgentBotTaskGoalInfo {
  rootId: string;
  title: string;
  phase: BuddyActivityPhase;
}

export function partitionAgentBotTasks(
  tasks: {
    allTasks?: readonly BotWorkspaceTaskItem[];
    sidebarTasks: readonly BotWorkspaceTaskItem[];
    snoozed: readonly BotWorkspaceTaskItem[];
    archived: readonly BotWorkspaceTaskItem[];
    archivedCount: number;
  },
  goalBySessionId: ReadonlyMap<string, AgentBotTaskGoalInfo>,
) {
  const open: BotWorkspaceTaskItem[] = [];
  const done: BotWorkspaceTaskItem[] = [];
  const seen = new Set<string>();
  const add = (item: BotWorkspaceTaskItem, group: 'open' | 'done') => {
    const key = `${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (group === 'open') open.push(item);
    else done.push(item);
  };
  for (const item of tasks.sidebarTasks) {
    const goalPhase = (item.session.deviceLinkDeviceId ? undefined : goalBySessionId.get(item.session.id))?.phase;
    const isFinished = item.status === 'done'
      || (!goalPhase && item.unreadDone && item.status !== 'awaiting' && item.status !== 'error' && item.status !== 'running')
      || (goalPhase === 'completed' && item.status !== 'awaiting' && item.status !== 'error' && item.status !== 'running');
    add(item, isFinished ? 'done' : 'open');
  }
  for (const item of tasks.allTasks ?? []) {
    if (item.bucket !== null || item.session.deviceLinkDeviceId || item.session.status !== 'active') continue;
    const goal = goalBySessionId.get(item.session.id);
    if (goal) add(item, goal.phase === 'completed' ? 'done' : 'open');
  }
  for (const item of tasks.snoozed) {
    add(item, 'open');
  }
  return {
    open,
    done,
    archived: tasks.archived,
    archivedCount: tasks.archivedCount,
  };
}

function taskRowToneAndLabel(
  item: BotWorkspaceTaskItem,
  goalInfo: AgentBotTaskGoalInfo | undefined,
  queue: AgentBotTaskQueue,
  t: (key: string) => string,
): { tone: GoalStatusTone; label: string } {
  if (queue === 'archived') {
    return { tone: 'neutral', label: t('bots.activity.archived') };
  }
  if (item.status === 'awaiting') {
    return { tone: 'warning', label: t('bots.activity.statusLabels.waiting') };
  }
  if (item.status === 'error') {
    return { tone: 'danger', label: t('bots.collab.status.failed') };
  }
  if (item.status === 'running') {
    return { tone: 'info', label: t('bots.workspace.inProgress') };
  }
  if (item.status === 'snoozed') {
    return { tone: 'neutral', label: t('ccAgent.sidebar.inbox.snoozed') };
  }
  if (goalInfo?.phase && goalInfo.phase !== 'completed') {
    return { tone: taskPhaseTone(goalInfo.phase), label: t(`bots.activity.phase.${goalInfo.phase}`) };
  }
  if (queue === 'done' || item.unreadDone || goalInfo?.phase === 'completed') {
    return { tone: 'success', label: t('bots.activity.phase.completed') };
  }
  return { tone: 'neutral', label: t('bots.activity.phase.queued') };
}

export function AgentBotTaskListView({
  open,
  done,
  archived,
  archivedCount,
  goalBySessionId,
  sourceLabels,
  onLoadMore,
  onOpenTask,
}: {
  open: readonly BotWorkspaceTaskItem[];
  done: readonly BotWorkspaceTaskItem[];
  archived: readonly BotWorkspaceTaskItem[];
  archivedCount: number;
  goalBySessionId: ReadonlyMap<string, AgentBotTaskGoalInfo>;
  sourceLabels: ReadonlyMap<string, string>;
  onLoadMore?(): void;
  onOpenTask(item: BotWorkspaceTaskItem): void;
}) {
  const { t } = useTranslation();
  const [queue, setQueue] = useState<AgentBotTaskQueue>('open');
  const [query, setQuery] = useState('');

  const matches = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return (item: BotWorkspaceTaskItem) => {
      if (!needle) return true;
      const goal = (item.session.deviceLinkDeviceId ? undefined : goalBySessionId.get(item.session.id))?.title ?? '';
      const source = sourceLabels.get(`${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`) ?? '';
      const title = item.session.title ?? '';
      return [title, goal, source].some(value => value.toLocaleLowerCase().includes(needle));
    };
  }, [goalBySessionId, query, sourceLabels]);

  const filteredOpen = useMemo(() => open.filter(matches), [matches, open]);
  const filteredDone = useMemo(() => done.filter(matches), [done, matches]);
  const filteredArchived = useMemo(() => archived.filter(matches), [archived, matches]);
  const isFiltered = query.trim().length > 0;

  const groups: ReadonlyArray<{ id: AgentBotTaskQueue; label: string; count: number; rows: readonly BotWorkspaceTaskItem[] }> = [
    { id: 'open', label: t('bots.activity.taskQueues.open'), count: filteredOpen.length, rows: filteredOpen },
    { id: 'done', label: t('bots.activity.taskQueues.done'), count: filteredDone.length, rows: filteredDone },
    {
      id: 'archived',
      label: t('bots.activity.taskQueues.archived'),
      count: isFiltered ? filteredArchived.length : archivedCount,
      rows: filteredArchived,
    },
  ];
  const current = groups.find(group => group.id === queue) ?? groups[0]!;

  return (
    <div
      data-testid="agent-bot-tasks-tab"
      className="flex min-h-0 flex-1 flex-col bg-[var(--surface)] px-3 pt-3 [container-type:inline-size] [@container(min-width:720px)]:px-5 [@container(min-width:720px)]:pt-4"
    >
      <div className="shrink-0">
        <h2 className="text-16 font-semibold leading-[1.3] text-[var(--text-primary)] [@container(min-width:720px)]:text-18">
          {t('bots.activity.executionSessions')}
        </h2>
        <div
          role="tablist"
          aria-label={t('bots.activity.executionSessions')}
          className="mt-2.5 flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {groups.map(group => {
            const active = queue === group.id;
            return (
              <button
                key={group.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`agent-bot-task-queue-${group.id}`}
                onClick={() => setQueue(group.id)}
                className={cn(
                  'inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 text-12 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  active
                    ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                <span>{group.label}</span>
                <span className="tabular-nums text-[var(--text-tertiary)]">{group.count}</span>
              </button>
            );
          })}
        </div>
        <div className="mt-2.5">
          <SearchInput
            value={query}
            onChange={setQuery}
            onClear={() => setQuery('')}
            placeholder={t('bots.activity.taskSearchPlaceholder')}
            aria-label={t('bots.activity.taskSearchPlaceholder')}
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-3">
        {current.rows.length === 0 ? (
          <p role="status" className="px-3 py-8 text-center text-12 text-[var(--text-tertiary)]">
            {t(isFiltered ? 'bots.activity.noTaskMatch' : 'bots.activity.noExecutions')}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {current.rows.map(item => {
              const key = `${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`;
              const goalInfo = (item.session.deviceLinkDeviceId ? undefined : goalBySessionId.get(item.session.id));
              const source = sourceLabels.get(key) ?? '';
              const meta = [source, goalInfo?.title].filter(Boolean).join(' · ');
              const title = item.session.title?.trim() || t('bots.collab.backgroundTask');
              const badge = taskRowToneAndLabel(item, goalInfo, queue, t);
              return (
                <button
                  key={key}
                  type="button"
                  data-testid="agent-bot-task-row"
                  data-task-id={item.session.id}
                  onClick={() => onOpenTask(item)}
                  className="flex min-h-12 w-full min-w-0 items-center gap-2.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-hover-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <MessageSquare size={15} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-13 font-medium leading-[1.4] text-[var(--text-primary)]" title={title}>
                      {title}
                    </span>
                    {meta && (
                      <span className="mt-0.5 block truncate text-11 leading-[1.35] text-[var(--text-tertiary)]" title={meta}>
                        {meta}
                      </span>
                    )}
                  </span>
                  <span
                    className={cn(
                      'shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-11 font-medium',
                      goalBadgeClassName(badge.tone),
                    )}
                  >
                    {badge.label}
                  </span>
                  <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                </button>
              );
            })}
            {queue === 'archived' && !isFiltered && archivedCount > archived.length && (
              <p className="px-2 pt-1 text-center text-11 tabular-nums text-[var(--text-tertiary)]">
                {t('bots.activity.archivedSliceHint', { shown: archived.length, total: archivedCount })}
              </p>
            )}
          </div>
        )}
        {queue === 'archived' && archivedCount > archived.length && onLoadMore && (
          <button type="button" className="mx-auto block rounded-lg px-3 py-2 text-12 hover:bg-[var(--surface-hover)]" onClick={onLoadMore}>
            {t('bots.glance.showMore')}
          </button>
        )}
      </div>
    </div>
  );
}
