import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, ListTree } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Spinner } from '@/components/ui/spinner';
import { agentBotActivityPhase, useEarlierAgentBotActivities } from '@/features/bots/AgentBotActivityWorkspace';
import { useAgentBotActivities } from '@/features/bots/useAgentBotActivities';
import { cn } from '@/lib/utils';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';

const STATE_ORDER: Record<AgentBotActivityItem['state'], number> = {
  waiting: 0,
  running: 1,
  reviewing: 2,
  completed: 3,
  failed: 4,
};

const LOAD_STEP = 40;
const ROW_CLASS = 'flex min-h-10 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]';

function ActivityListRow({ item, archived, onOpen }: {
  item: AgentBotActivityItem;
  archived: boolean;
  onOpen(activity: AgentBotActivityItem): void;
}) {
  const { t } = useTranslation();
  const title = item.title || t('bots.activity.title');
  const count = item.executionSessionCount ?? item.projects.length;
  const state = archived ? t('bots.activity.archived')
    : t(`bots.activity.phase.${agentBotActivityPhase[item.state]}`);
  return (
    <button type="button" data-testid="agent-activity-list-row" data-agent-activity-state={item.state}
      data-agent-activity-archived={archived ? 'true' : undefined}
      onClick={() => onOpen(item)} className={ROW_CLASS}>
      <ListTree size={15} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
      <span className="min-w-0 flex-1">
        <span title={title} className={cn('block truncate text-13 leading-[1.4]',
          archived ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]')}>
          {title}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-11 leading-[1.35] text-[var(--text-tertiary)]">
          <span className={cn('shrink-0', !archived && item.state === 'waiting' && 'text-[var(--text-primary)]')}>{state}</span>
          {count > 0 && <>
            <span aria-hidden>·</span>
            <span className="shrink-0">{t('bots.activity.executionSessionCount', { count })}</span>
          </>}
        </span>
      </span>
      <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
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
  const activities = useAgentBotActivities(botId, sessionId, undefined, enabled);
  const history = useEarlierAgentBotActivities(sessionId, activities.rows ?? []);
  const archived = useAgentBotActivities(botId, sessionId, undefined, enabled, false, true);
  const archivedHistory = useEarlierAgentBotActivities(sessionId, archived.rows ?? [], true);
  const archivedRootIds = useMemo(
    () => new Set(archivedHistory.items.map(item => item.rootId)),
    [archivedHistory.items],
  );
  const items = useMemo(
    () => [...history.items]
      .filter(item => !archivedRootIds.has(item.rootId))
      .sort((left, right) =>
        STATE_ORDER[left.state] - STATE_ORDER[right.state] || right.updatedAt - left.updatedAt),
    [archivedRootIds, history.items],
  );
  const activeRootIds = useMemo(
    () => new Set(history.items.map(item => item.rootId)),
    [history.items],
  );
  const archivedItems = archivedHistory.items.filter(item => !activeRootIds.has(item.rootId));
  return (
    <div data-testid="agent-activity-list-page" className="flex h-full min-h-0 w-full flex-col bg-[var(--surface)]">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-3">
        <ListTree size={15} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
        <h2 className="min-w-0 flex-1 truncate text-13 font-medium text-[var(--text-primary)]">{t('bots.activity.title')}</h2>
        <span data-testid="agent-activity-count" className="shrink-0 text-12 tabular-nums text-[var(--text-tertiary)]">{items.length}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2">
        {items.length > 0 ? items.map(item => (
          <ActivityListRow key={item.rootId} item={item} archived={false} onOpen={onOpen} />
        )) : <StatusLine failed={Boolean(activities.failed)} loading={enabled && !activities.rows && !activities.failed}
          onRetry={activities.retry} />}
        {history.canLoad && <SectionMore
          label={t(history.loading ? 'bots.activity.loading' : 'bots.glance.showMore')}
          disabled={history.loading}
          onClick={() => void history.loadOlder(history.items.length + LOAD_STEP)} />}
        {(archivedItems.length > 0 || archived.failed) && (
          <div className="mt-2 border-t border-[var(--border-default)] pt-1">
            <button type="button" aria-expanded={archiveOpen} onClick={() => setArchiveOpen(!archiveOpen)}
              className="flex min-h-9 w-full items-center gap-1.5 rounded-lg px-2 text-left text-12 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
              <span className="min-w-0 flex-1 truncate">{t('bots.activity.archiveHistory')}</span>
              <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">{archivedItems.length}</span>
              {archiveOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            </button>
            {archiveOpen && (
              <>
                {archivedItems.map(item => (
                  <ActivityListRow key={item.rootId} item={item} archived onOpen={onOpen} />
                ))}
                {archivedHistory.canLoad && <SectionMore
                  label={t(archivedHistory.loading ? 'bots.activity.loading' : 'bots.glance.showMore')}
                  disabled={archivedHistory.loading}
                  onClick={() => void archivedHistory.loadOlder(archivedItems.length + LOAD_STEP)} />}
                {archivedItems.length === 0 && <StatusLine failed={Boolean(archived.failed)}
                  loading={enabled && !archived.rows && !archived.failed} onRetry={archived.retry} />}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
