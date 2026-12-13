import { useEffect, useMemo, useState } from 'react';
import { ListTree } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { CountBadge } from '@/components/ui/badge';
import { agentBotActivityPhase } from '@/features/bots/AgentBotActivityWorkspace';
import { useAgentBotActivities } from '@/features/bots/useAgentBotActivities';
import type { TaskInboxSectionPreview } from '@/features/cc-agent/sidebar/TaskInboxSectionList';
import { cn } from '@/lib/utils';
import type { AgentBotActivityItem } from '../../../../../shared/agentBotActivities';
import { BotGlanceSectionList } from './BotGlanceSectionList';

const STATE_ORDER: Record<AgentBotActivityItem['state'], number> = {
  waiting: 0,
  running: 1,
  reviewing: 2,
  completed: 3,
  failed: 4,
};

function ActivityRow({
  item,
  archived,
  onOpen,
}: {
  item: AgentBotActivityItem;
  archived: boolean;
  onOpen(activity: AgentBotActivityItem): void;
}) {
  const { t } = useTranslation();
  const title = item.title || t('bots.activity.title');
  const count = item.executionSessionCount ?? item.projects.length;
  return (
    <button
      type="button"
      data-testid="bot-glance-activity"
      data-agent-activity-state={item.state}
      data-agent-activity-archived={archived ? 'true' : undefined}
      onClick={() => onOpen(item)}
      className="flex min-h-8 w-full items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
    >
      <ListTree size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
      <span title={title} className={cn('min-w-0 flex-1 truncate text-12 leading-[1.45]',
        archived || item.state === 'completed' ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]')}>
        {title}
      </span>
      <span className={cn('shrink-0 whitespace-nowrap text-11',
        !archived && item.state === 'waiting' ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]')}>
        {archived ? t('bots.activity.archived') : t(`bots.activity.phase.${agentBotActivityPhase[item.state]}`)}
      </span>
      {count > 0 && <CountBadge count={count} max={count}
        label={t('bots.activity.executionSessionCount', { count })} />}
    </button>
  );
}

function EmptyState({ failed, onRetry, loading }: { failed: boolean; onRetry(): void; loading: boolean }) {
  const { t } = useTranslation();
  if (failed) {
    return <button type="button" onClick={onRetry}
      className="w-full rounded-lg px-2 py-1.5 text-left text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
      {t('bots.activity.loadFailed')} · {t('bots.activity.retry')}
    </button>;
  }
  return <div className="px-2 py-1.5 text-12 leading-[1.5] text-[var(--text-tertiary)]">
    {t(loading ? 'bots.activity.loading' : 'bots.activity.empty')}
  </div>;
}

export function BotGlanceActivitySection({
  botId,
  sessionId,
  enabled,
  preview,
  onOpen,
}: {
  botId: string;
  sessionId: string;
  enabled: boolean;
  preview: TaskInboxSectionPreview;
  onOpen(activity: AgentBotActivityItem): void;
}) {
  const { t } = useTranslation();
  const activities = useAgentBotActivities(botId, sessionId, undefined, enabled);
  const archived = useAgentBotActivities(botId, sessionId, undefined, enabled, false, true);
  const [cachedActive, setCachedActive] = useState<readonly AgentBotActivityItem[]>([]);
  const [cachedArchived, setCachedArchived] = useState<readonly AgentBotActivityItem[]>([]);
  useEffect(() => {
    if (activities.rows) setCachedActive(activities.rows);
  }, [activities.rows]);
  useEffect(() => {
    if (archived.rows) setCachedArchived(archived.rows);
  }, [archived.rows]);
  const activeItems = useMemo(
    () => [...(activities.rows ?? cachedActive)].sort((left, right) =>
      STATE_ORDER[left.state] - STATE_ORDER[right.state] || right.updatedAt - left.updatedAt),
    [activities.rows, cachedActive],
  );
  const archivedItems = archived.rows ?? cachedArchived;
  return (
    <>
      <BotGlanceSectionList
        id="activity"
        testId="bot-glance-section-activity"
        label={t('bots.activity.title')}
        items={activeItems}
        itemKey={(item) => item.rootId}
        renderItem={(item) => <ActivityRow item={item} archived={false} onOpen={onOpen} />}
        empty={<EmptyState failed={Boolean(activities.failed)} onRetry={activities.retry}
          loading={enabled && !activities.rows} />}
        {...preview}
      />
      {archivedItems.length > 0 || archived.failed ? (
        <BotGlanceSectionList
          id="activity-archive"
          testId="bot-glance-section-activity-archive"
          label={t('bots.activity.archiveHistory')}
          items={archivedItems}
          itemKey={(item) => item.rootId}
          count={archivedItems.length || null}
          collapsedByDefault
          empty={<EmptyState failed={Boolean(archived.failed)} onRetry={archived.retry} loading={false} />}
          renderItem={(item) => <ActivityRow item={item} archived onOpen={onOpen} />}
          {...preview}
        />
      ) : null}
    </>
  );
}
