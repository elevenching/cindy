import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Spinner } from '@/components/ui/spinner';
import { SearchInput } from '@/components/ui/search-input';
import { executionProjectLabel } from './ExecutionPicker';
import { agentBotActivityVisualStatus } from '@/features/bots/agentBotActivityPresentation';
import { BotRelativeTimestamp } from '@/features/bots/BotRelativeTimestamp';
import { BotTaskStatusIcon } from '@/features/bots/BotTaskStatusIcon';
import {
  TaskInboxSectionList,
  taskInboxSectionsClassName,
  useTaskInboxSectionExpansion,
} from '@/features/cc-agent/sidebar/TaskInboxSectionList';
import { useEarlierAgentBotActivities } from '@/features/bots/AgentBotActivityWorkspace';
import { useAgentBotActivities } from '@/features/bots/useAgentBotActivities';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { localizeSubscriptionAccountError } from '@cindy/maker-shared/error-redaction';

const LOAD_STEP = 40;
const PREVIEW_LIMIT = 5;
const ROW_CLASS = 'flex min-h-10 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]';

function ActivityListRow({ item, onOpen }: {
  item: AgentBotActivityItem;
  onOpen(activity: AgentBotActivityItem): void;
}) {
  const { t, i18n } = useTranslation();
  const title = item.title || t('bots.activity.title');
  const count = item.executionSessionCount ?? item.projects.length;
  const projects = [...new Set(item.projects.map(executionProjectLabel).filter(Boolean))].join('、');
  const failureReason = item.state === 'failed' && item.failureReason
    ? localizeSubscriptionAccountError(item.failureReason, t, i18n?.resolvedLanguage ?? i18n?.language) ?? item.failureReason
    : undefined;
  const lifecycle = item.archivedAt === undefined ? item.lifecycle?.phase : undefined;
  const lifecyclePending = lifecycle !== undefined && ['pending', 'cleaning', 'archiving'].includes(lifecycle);
  const lifecycleFailed = lifecycle === 'failed';
  const status = lifecyclePending ? 'running' : lifecycleFailed ? 'error' : agentBotActivityVisualStatus[item.state];
  const lifecycleLabel = lifecyclePending ? t('bots.activity.lifecyclePending')
    : lifecycleFailed ? t('bots.activity.lifecycleArchiveFailed') : undefined;
  return (
    <button type="button" data-testid="agent-activity-list-row" data-agent-activity-state={item.state}
      data-agent-activity-lifecycle={lifecycle}
      onClick={() => onOpen(item)} className={ROW_CLASS}>
      <BotTaskStatusIcon status={status} size={13} />
      <span className="min-w-0 flex-1">
        <span title={title} className="block truncate text-13 leading-[1.4] text-[var(--text-primary)]">
          {title}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-11 leading-[1.35] text-[var(--text-tertiary)]">
          {projects && <><span className="min-w-0 truncate" title={projects}>{projects}</span><span aria-hidden>·</span></>}
          {lifecycleLabel && <>
            <span className={lifecycleFailed ? 'min-w-0 truncate text-[var(--error-fg)]' : 'shrink-0'}>{lifecycleLabel}</span>
            {(count > 0 || failureReason) && <span aria-hidden>·</span>}
          </>}
          {count > 0 && <>
            <span className="shrink-0">{t('bots.activity.executionSessionCount', { count })}</span>
            <span aria-hidden>·</span>
          </>}
          <BotRelativeTimestamp timestampAt={item.updatedAt} working={item.state === 'running'}
            className="shrink-0 tabular-nums" />
          {failureReason && <>
            <span aria-hidden>·</span>
            <span className="min-w-0 truncate text-[var(--error-fg)]" title={failureReason}>{failureReason}</span>
          </>}
        </span>
      </span>
    </button>
  );
}

function StatusLine({ failed, loading, onRetry }: { failed: boolean; loading: boolean; onRetry(): void }) {
  const { t } = useTranslation();
  if (failed) {
    return <button type="button" onClick={onRetry}
      className="w-full rounded-lg px-3 py-2 text-left text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
      {t('bots.activity.loadFailed')} · {t('bots.activity.retry')}
    </button>;
  }
  return <div role="status" className="flex items-center gap-2 px-3 py-2 text-12 text-[var(--text-tertiary)]">
    {loading && <Spinner size={12} aria-hidden />}
    <span>{t(loading ? 'bots.activity.loading' : 'bots.activity.empty')}</span>
  </div>;
}

function SectionMore({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick(): void }) {
  return <button type="button" disabled={disabled} onClick={onClick}
    className="mx-auto mt-1 flex min-h-8 items-center rounded-full px-3 text-12 text-[var(--text-secondary)] enabled:hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)]">
    {label}
  </button>;
}

export function AgentBotActivityListPage({ botId, sessionId, enabled, onOpen }: {
  botId: string;
  sessionId: string;
  enabled: boolean;
  onOpen(activity: AgentBotActivityItem): void;
}) {
  const { t } = useTranslation();
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [project, setProject] = useState('');
  const expansion = useTaskInboxSectionExpansion();
  const activities = useAgentBotActivities(botId, sessionId, undefined, enabled);
  const history = useEarlierAgentBotActivities(sessionId, activities.rows ?? []);
  const archived = useAgentBotActivities(botId, sessionId, undefined, enabled, false, true);
  const archivedHistory = useEarlierAgentBotActivities(sessionId, archived.rows ?? [], true);
  const options = new Map<string, string>();
  for (const item of [...history.items, ...archivedHistory.items]) {
    for (const execution of item.projects) {
      const label = executionProjectLabel(execution);
      if (label) options.set(execution.projectPath || label, label);
    }
  }
  const matches = useMemo(() => {
    const search = query.trim().toLocaleLowerCase();
    return (item: AgentBotActivityItem) => (!project || item.projects.some(execution =>
      (execution.projectPath || executionProjectLabel(execution)) === project)) && (!search ||
      [item.title, ...item.projects.map(executionProjectLabel)].some(label => label?.toLocaleLowerCase().includes(search)));
  }, [project, query]);
  const archivedRootIds = useMemo(
    () => new Set(archivedHistory.items.map(item => item.rootId)),
    [archivedHistory.items],
  );
  const items = useMemo(
    () => history.items
      .filter(item => !archivedRootIds.has(item.rootId) && matches(item))
      .sort((left, right) => right.updatedAt - left.updatedAt),
    [archivedRootIds, history.items, matches],
  );
  const activeRootIds = useMemo(
    () => new Set(history.items.map(item => item.rootId)),
    [history.items],
  );
  const archivedItems = useMemo(
    () => archivedHistory.items
      .filter(item => !activeRootIds.has(item.rootId) && matches(item))
      .sort((left, right) => (right.archivedAt ?? right.updatedAt) - (left.archivedAt ?? left.updatedAt)),
    [activeRootIds, archivedHistory.items, matches],
  );
  const sections = useMemo(() => {
    const groups: Record<'waiting' | 'active' | 'failed' | 'completed', AgentBotActivityItem[]> = {
      waiting: [], active: [], failed: [], completed: [],
    };
    for (const item of items) {
      const lifecycle = item.archivedAt === undefined ? item.lifecycle?.phase : undefined;
      if (lifecycle && ['pending', 'cleaning', 'archiving'].includes(lifecycle)) groups.active.push(item);
      else if (lifecycle === 'failed') groups.failed.push(item);
      else if (item.state === 'waiting') groups.waiting.push(item);
      else if (item.state === 'failed') groups.failed.push(item);
      else if (item.state === 'completed') groups.completed.push(item);
      else groups.active.push(item);
    }
    return [
      { id: 'waiting', label: t('bots.activity.needsMe'), items: groups.waiting },
      { id: 'active', label: t('bots.workspace.inProgress'), items: groups.active },
      { id: 'failed', label: t('bots.activity.followUp'), items: groups.failed },
      { id: 'completed', label: t('bots.workspace.done'), items: groups.completed },
    ].filter(section => section.items.length > 0);
  }, [items, t]);
  const preview = {
    expansion,
    previewLimit: PREVIEW_LIMIT,
    moreLabel: (count: number) => t('bots.workspace.showMoreCount', { count }),
    lessLabel: t('bots.glance.showLess'),
  };
  return (
    <div data-testid="agent-activity-list-page" className="flex h-full min-h-0 w-full flex-col bg-[var(--surface)]">
      <div className="flex items-center gap-2 px-3 pt-3">
        <div className="min-w-0 flex-1">
          <SearchInput value={query} onChange={setQuery} onClear={() => setQuery('')}
            placeholder={t('bots.activity.search')} aria-label={t('bots.activity.search')} />
        </div>
        {(options.size > 0 || project) && <select className="h-8 max-w-[42%] rounded-lg bg-[var(--surface-chip)] px-2 text-12"
          value={project} aria-label={t('bots.activity.allProjects')} onChange={event => setProject(event.target.value)}>
          <option value="">{t('bots.activity.allProjects')}</option>
          {[...options].map(([path, label]) => <option key={path} value={path} title={path}>{label}</option>)}
        </select>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2">
        <div className={taskInboxSectionsClassName}>
          {sections.map(section => (
            <TaskInboxSectionList
              key={section.id}
              id={section.id}
              testId={`agent-activity-section-${section.id}`}
              label={section.label}
              items={section.items}
              itemKey={item => item.rootId}
              renderItem={item => <ActivityListRow item={item} onOpen={onOpen} />}
              {...preview}
            />
          ))}
          {sections.length === 0 && (activities.rows && !activities.failed && (query.trim() || project)
            ? archivedItems.length === 0 && <p role="status" className="px-3 py-2 text-12 text-[var(--text-secondary)]">{t('bots.activity.noMatch')}</p>
            : <StatusLine failed={Boolean(activities.failed)} loading={enabled && !activities.rows && !activities.failed} onRetry={activities.retry} />)}
          {history.canLoad && <SectionMore
            label={t(history.loading ? 'bots.activity.loading' : 'bots.glance.showMore')}
            disabled={history.loading}
            onClick={() => void history.loadOlder(history.items.length + LOAD_STEP)} />}
          {(archivedItems.length > 0 || archived.failed || archivedHistory.canLoad) && (
            <div className="mt-2 border-t border-[var(--border-default)] pt-1">
              <TaskInboxSectionList
                id="archived"
                testId="agent-activity-section-archived"
                label={t('bots.activity.archiveHistory')}
                items={archivedItems}
                itemKey={item => item.rootId}
                renderItem={item => <ActivityListRow item={item} onOpen={onOpen} />}
                collapse={{ collapsed: !archiveOpen, setCollapsed: next => setArchiveOpen(!next) }}
                empty={<StatusLine failed={Boolean(archived.failed)}
                  loading={enabled && !archived.rows && !archived.failed} onRetry={archived.retry} />}
                {...preview}
              />
              {archiveOpen && archivedHistory.canLoad && <SectionMore
                label={t(archivedHistory.loading ? 'bots.activity.loading' : 'bots.glance.showMore')}
                disabled={archivedHistory.loading}
                onClick={() => void archivedHistory.loadOlder(archivedHistory.items.length + LOAD_STEP)} />}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
