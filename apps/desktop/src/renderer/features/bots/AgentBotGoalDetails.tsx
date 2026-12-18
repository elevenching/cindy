import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { UnderlineTabs, type UnderlineTabItem } from '@/components/ui/underline-tabs';
import { openExternalFileInSidebarFileBrowser } from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { toast } from '@/lib/toast';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import type { BuddyActivityView } from '../../../shared/buddyActivity';
import { BotRelativeTimestamp } from './BotRelativeTimestamp';
import { BotTaskStatusIcon } from './BotTaskStatusIcon';
import { AgentBotGoalMaterials } from './AgentBotGoalMaterials';
import { AgentBotGoalProgress, type OpenGoalMessage } from './AgentBotGoalProgress';
import { AgentBotGoalTasks } from './AgentBotGoalTasks';
import { executionProjectLabel } from './ExecutionPicker';
import { agentBotActivityVisualStatus } from './agentBotActivityPresentation';
import {
  buildGoalProgressEntries,
  buildGoalTasks,
  collectGoalMaterialPaths,
  deriveGoalMaterials,
  goalDayKey,
  goalStatePhase,
  latestGoalResult,
  type AgentBotGoalTab,
  type AgentBotMaterialFile,
  type AgentBotMaterialType,
  type AgentBotProgressEntry,
  type AgentBotProgressFilter,
  type AgentBotTaskEntry,
  type AgentBotTaskGroup,
} from './agentBotGoalDetailsModel';

const TASK_GROUP_LABEL_KEYS: Record<AgentBotTaskGroup, string> = {
  active: 'bots.activity.tasks.groups.active',
  attention: 'bots.activity.tasks.groups.attention',
  done: 'bots.activity.tasks.groups.done',
};

const MATERIAL_TYPE_SUMMARY_ORDER: readonly AgentBotMaterialType[] = ['document', 'code', 'image', 'spreadsheet', 'other'];

function executionPhaseLabel(
  project: BuddyActivityView,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (project.cancellation) return t(`bots.activity.cancellation.${project.cancellation}`);
  if (project.waitingForWorkers) return t('bots.activity.waitingForWorkers');
  return t(`bots.activity.phase.${project.phase}`);
}

export function AgentBotGoalDetails({
  activity,
  messages,
  sessionId,
  onOpenMessage,
  onOpenSession,
  onOpenResult,
  onConversation,
  renderSession,
  loadingMore,
  loadMore,
}: {
  activity: AgentBotActivityItem;
  messages: readonly ChatMessage[];
  sessionId: string;
  onOpenMessage: OpenGoalMessage;
  onOpenSession(sessionId: string): void;
  onOpenResult?: () => void;
  onConversation?: () => void;
  renderSession(project: BuddyActivityView): ReactNode;
  loadingMore: boolean;
  loadMore(): Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<AgentBotGoalTab>('overview');
  const [progressFilter, setProgressFilter] = useState<AgentBotProgressFilter>('all');
  const [expandedEntries, setExpandedEntries] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedDays, setCollapsedDays] = useState<ReadonlySet<string>>(() => new Set());
  const [focusClientId, setFocusClientId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollPositions = useRef<Partial<Record<AgentBotGoalTab, number>>>({});
  const entries = useMemo<AgentBotProgressEntry[]>(() => buildGoalProgressEntries(activity, messages, {
    phase: phase => t(`bots.activity.phase.${phase}`),
    startedSession: title => t('bots.activity.startedSession', { title }),
    openSession: t('bots.activity.openSession'),
  }), [activity, messages, t]);
  const tasks = useMemo<AgentBotTaskEntry[]>(() => buildGoalTasks(activity), [activity]);
  const materialPaths = useMemo(() => collectGoalMaterialPaths(activity.materials, messages), [activity.materials, messages]);
  const materials = useMemo<AgentBotMaterialFile[]>(() => deriveGoalMaterials(materialPaths), [materialPaths]);
  const latestResult = useMemo(() => latestGoalResult(activity, entries), [activity, entries]);
  const archived = activity.archivedAt !== undefined;
  const lifecyclePhase = archived ? undefined : activity.lifecycle?.phase;
  const lifecyclePending = lifecyclePhase !== undefined && ['pending', 'cleaning', 'archiving'].includes(lifecyclePhase);
  const lifecycleFailed = lifecyclePhase === 'failed';
  const statusLabel = archived
    ? t('bots.activity.archivedStatusDetail', { phase: t(`bots.activity.phase.${goalStatePhase(activity.state)}`) })
    : lifecycleFailed
      ? t('bots.activity.lifecycleArchiveFailed')
      : lifecyclePending
        ? t('bots.activity.lifecyclePending')
        : t(`bots.activity.phase.${goalStatePhase(activity.state)}`);
  const executionCount = activity.executionSessionCount ?? activity.projects.length;
  const taskGroupCounts = useMemo(() => {
    const counts: Record<AgentBotTaskGroup, number> = { active: 0, attention: 0, done: 0 };
    for (const task of tasks) counts[task.group] += 1;
    return counts;
  }, [tasks]);
  const materialTypeCounts = useMemo(() => {
    const counts: Record<AgentBotMaterialType, number> = {
      document: 0,
      spreadsheet: 0,
      image: 0,
      code: 0,
      other: 0,
    };
    for (const file of materials) counts[file.type] += 1;
    return counts;
  }, [materials]);
  const taskSummaryParts = (['active', 'attention', 'done'] as const)
    .filter(group => taskGroupCounts[group] > 0)
    .map(group => `${t(TASK_GROUP_LABEL_KEYS[group])} ${taskGroupCounts[group]}`);
  const materialSummary = MATERIAL_TYPE_SUMMARY_ORDER
    .filter(type => materialTypeCounts[type] > 0)
    .slice(0, 2)
    .map(type => `${t(`bots.activity.files.types.${type}`)} ${materialTypeCounts[type]}`)
    .join(' · ');
  const keyProgressCount = entries.filter(entry => entry.key).length;
  const selectTab = (next: AgentBotGoalTab) => {
    if (next === tab) return;
    if (scrollRef.current) scrollPositions.current[tab] = scrollRef.current.scrollTop;
    setTab(next);
  };
  useEffect(() => {
    if (!scrollRef.current) return;
    scrollRef.current.scrollTop = scrollPositions.current[tab] ?? 0;
  }, [tab]);
  useEffect(() => {
    if (tab !== 'progress' || !focusClientId) return;
    const container = scrollRef.current;
    if (!container) return;
    const target = Array.from(container.querySelectorAll<HTMLElement>('[data-progress-client-id]'))
      .find(node => node.dataset.progressClientId === focusClientId);
    setFocusClientId(null);
    target?.scrollIntoView?.({ block: 'center' });
  }, [tab, focusClientId, progressFilter, entries]);
  const previewMaterial = async (path: string) => {
    try {
      await openExternalFileInSidebarFileBrowser(sessionId, path);
    } catch {
      toast.error(t('bots.glance.openFailed'));
    }
  };
  const toggleExpandedEntry = (id: string) => {
    setExpandedEntries(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleCollapsedDay = (dayKey: string) => {
    setCollapsedDays(previous => {
      const next = new Set(previous);
      if (next.has(dayKey)) next.delete(dayKey);
      else next.add(dayKey);
      return next;
    });
  };
  const openLatestResult = () => {
    const entry = latestResult?.entry;
    if (entry) {
      setProgressFilter('all');
      setExpandedEntries(previous => new Set(previous).add(entry.id));
      const dayKey = goalDayKey(entry.at);
      setCollapsedDays(previous => {
        if (!previous.has(dayKey)) return previous;
        const next = new Set(previous);
        next.delete(dayKey);
        return next;
      });
      if (entry.clientId) setFocusClientId(entry.clientId);
      selectTab('progress');
      return;
    }
    if (onOpenResult) {
      onOpenResult();
      return;
    }
    selectTab('progress');
  };
  const tabItems: UnderlineTabItem<AgentBotGoalTab>[] = [
    {
      value: 'overview',
      label: t('bots.activity.tabs.overview'),
      id: 'agent-bot-goal-tab-overview',
      'aria-controls': 'agent-bot-goal-panel-overview',
    },
    {
      value: 'tasks',
      label: t('bots.activity.tabs.tasks'),
      count: tasks.length,
      id: 'agent-bot-goal-tab-tasks',
      'aria-controls': 'agent-bot-goal-panel-tasks',
    },
    {
      value: 'materials',
      label: t('bots.activity.tabs.materials'),
      count: materials.length,
      id: 'agent-bot-goal-tab-materials',
      'aria-controls': 'agent-bot-goal-panel-materials',
    },
    {
      value: 'progress',
      label: t('bots.activity.tabs.progress'),
      count: entries.length,
      id: 'agent-bot-goal-tab-progress',
      'aria-controls': 'agent-bot-goal-panel-progress',
    },
  ];
  const previewTasks = tasks.slice(0, 2);
  const previewMaterials = materials.slice(0, 4);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="agent-bot-goal-details">
      <UnderlineTabs
        value={tab}
        items={tabItems}
        onValueChange={selectTab}
        aria-label={t('bots.activity.title')}
        className="shrink-0 gap-x-5 px-3.5 pt-2"
      />
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-3">
        {tab === 'overview' && (
          <div
            role="tabpanel"
            id="agent-bot-goal-panel-overview"
            aria-labelledby="agent-bot-goal-tab-overview"
            data-testid="agent-bot-goal-overview"
            className="space-y-4"
          >
            {activity.description && (
              <section>
                <h3 className="mb-1.5 text-13 font-semibold leading-[1.45] text-[var(--text-primary)]">
                  {t('bots.activity.goalDescription')}
                </h3>
                <p className="whitespace-pre-wrap break-words text-14 leading-[1.75] text-[var(--text-primary-body-strong)]">
                  {activity.description}
                </p>
              </section>
            )}
            <section className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 font-medium text-[var(--text-primary)]">
                  <BotTaskStatusIcon status={agentBotActivityVisualStatus[activity.state]} size={11} />
                  {statusLabel}
                </span>
                {executionCount > 0 && (
                  <span className="text-12 text-[var(--text-secondary-mid)]">
                    {t('bots.activity.executionSessionCount', { count: executionCount })}
                  </span>
                )}
                <span className="ml-auto text-12 tabular-nums text-[var(--text-secondary-mid)]">
                  <BotRelativeTimestamp timestampAt={activity.updatedAt} working={activity.state === 'running'} />
                </span>
              </div>
              {latestResult && (
                <div className="mt-3">
                  <div className="mb-1 flex items-center gap-1.5 text-11 font-semibold text-[var(--status-success)]">
                    <Check size={12} aria-hidden />
                    {t('bots.activity.overview.latestResult')}
                  </div>
                  <p className="line-clamp-3 break-words text-14 font-medium leading-[1.6] text-[var(--text-primary)]">
                    {latestResult.summary}
                  </p>
                </div>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                {latestResult && (
                  <Button variant="primary" size="sm" compact onClick={openLatestResult}>
                    {t('bots.activity.overview.viewResult')}
                  </Button>
                )}
                <Button variant="secondary" size="sm" compact onClick={() => selectTab('progress')}>
                  {t('bots.activity.overview.viewProgress')}
                </Button>
              </div>
            </section>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => selectTab('tasks')}
                className="min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <span className="block text-18 font-semibold leading-[1.25] tabular-nums text-[var(--text-primary)]">{tasks.length}</span>
                <span className="mt-0.5 block text-12 font-medium text-[var(--text-primary)]">{t('bots.activity.tabs.tasks')}</span>
                {taskSummaryParts.length > 0 && (
                  <span className="mt-0.5 flex flex-wrap gap-x-1 text-12 leading-[1.45] text-[var(--text-secondary-mid)]">
                    {taskSummaryParts.map((part, index) => (
                      <span key={part} className="whitespace-nowrap">
                        {index > 0 && <span aria-hidden>· </span>}
                        {part}
                      </span>
                    ))}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => selectTab('materials')}
                className="min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <span className="block text-18 font-semibold leading-[1.25] tabular-nums text-[var(--text-primary)]">{materials.length}</span>
                <span className="mt-0.5 block text-12 font-medium text-[var(--text-primary)]">{t('bots.activity.tabs.materials')}</span>
                {materialSummary && <span className="mt-0.5 block text-12 leading-[1.45] text-[var(--text-secondary-mid)]">{materialSummary}</span>}
              </button>
              <button
                type="button"
                onClick={() => selectTab('progress')}
                className="min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <span className="block text-18 font-semibold leading-[1.25] tabular-nums text-[var(--text-primary)]">{entries.length}</span>
                <span className="mt-0.5 block text-12 font-medium text-[var(--text-primary)]">{t('bots.activity.tabs.progress')}</span>
                <span className="mt-0.5 block text-12 leading-[1.45] text-[var(--text-secondary-mid)]">
                  {t('bots.activity.overview.keyProgress', { count: keyProgressCount })}
                </span>
              </button>
            </div>
            {previewTasks.length > 0 && (
              <section>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <h3 className="text-13 font-semibold text-[var(--text-primary)]">{t('bots.activity.overview.recentTasks')}</h3>
                  <button
                    type="button"
                    onClick={() => selectTab('tasks')}
                    className="rounded-lg px-1.5 py-1 text-12 font-medium text-[var(--text-primary)] underline decoration-[var(--border-default)] underline-offset-2 hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    {t('bots.activity.overview.viewAll', { count: tasks.length })}
                  </button>
                </div>
                <div className="flex flex-col gap-1.5">
                  {previewTasks.map(task => (
                    <button
                      key={task.key}
                      type="button"
                      title={task.project.title || t('bots.activity.openSession')}
                      onClick={() => onOpenSession(task.key)}
                      className="flex w-full min-w-0 items-center gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-13 font-medium leading-[1.45] text-[var(--text-primary)]">
                          {task.project.title || t('bots.activity.openSession')}
                        </span>
                        <span className="mt-0.5 block truncate text-12 leading-[1.4] text-[var(--text-secondary-mid)]">
                          {[executionProjectLabel(task.project), executionPhaseLabel(task.project, t)].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                      <ChevronRight size={14} className="shrink-0 text-[var(--text-secondary-mid)]" aria-hidden />
                    </button>
                  ))}
                </div>
              </section>
            )}
            {previewMaterials.length > 0 && (
              <section>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <h3 className="text-13 font-semibold text-[var(--text-primary)]">{t('bots.activity.overview.recentMaterials')}</h3>
                  <button
                    type="button"
                    onClick={() => selectTab('materials')}
                    className="rounded-lg px-1.5 py-1 text-12 font-medium text-[var(--text-primary)] underline decoration-[var(--border-default)] underline-offset-2 hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    {t('bots.activity.overview.viewAll', { count: materials.length })}
                  </button>
                </div>
                <div className="flex flex-col gap-1.5">
                  {previewMaterials.map(file => (
                    <button
                      key={file.path}
                      type="button"
                      title={file.path}
                      data-overview-material={file.path}
                      onClick={() => void previewMaterial(file.path)}
                      className="flex w-full min-w-0 items-center gap-2.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      <FileTypeIcon name={file.name} size={15} className="shrink-0 text-[var(--text-secondary-mid)]" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-13 font-medium leading-[1.45] text-[var(--text-primary)]">{file.name}</span>
                        <span className="mt-0.5 block truncate text-12 leading-[1.4] text-[var(--text-secondary-mid)]">{file.directoryLabel}</span>
                      </span>
                      <ChevronRight size={14} className="shrink-0 text-[var(--text-secondary-mid)]" aria-hidden />
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
        {tab === 'tasks' && (
          <div
            role="tabpanel"
            id="agent-bot-goal-panel-tasks"
            aria-labelledby="agent-bot-goal-tab-tasks"
          >
            <AgentBotGoalTasks tasks={tasks} renderSession={renderSession} onConversation={onConversation} />
          </div>
        )}
        {tab === 'materials' && (
          <AgentBotGoalMaterials files={materials} onPreview={path => void previewMaterial(path)} />
        )}
        {tab === 'progress' && (
          <AgentBotGoalProgress
            entries={entries}
            sessionId={sessionId}
            filter={progressFilter}
            onFilterChange={setProgressFilter}
            expanded={expandedEntries}
            onToggleExpand={toggleExpandedEntry}
            collapsedDays={collapsedDays}
            onToggleDay={toggleCollapsedDay}
            loadingMore={loadingMore}
            hasMore={Boolean(activity.transcript?.next)}
            loadMore={loadMore}
            onOpenMessage={onOpenMessage}
          />
        )}
      </div>
    </div>
  );
}
