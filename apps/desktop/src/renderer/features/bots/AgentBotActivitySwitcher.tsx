import { useState } from 'react';
import { Archive, ArchiveRestore, ChevronDown, ListTree } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { beginSidebarSelection } from '@/features/right-sidebar/lib/sidebarSelection';
import { CountBadge } from '@/components/ui/badge';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import {
  AgentBotCloseoutProgress,
  agentBotActivityPhase,
  openActivity,
  useAgentBotActivityActions,
  useEarlierAgentBotActivities,
} from './AgentBotActivityWorkspace';
import { GlanceChoices, GlancePopover } from './GlancePicker';
import { useAgentBotActivities } from './useAgentBotActivities';

const ROW_BUTTON_CLASS = 'select-none outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]';

function MoreRow({ label, expanded, disabled, onClick }: {
  label: string; expanded: boolean; disabled?: boolean; onClick(): void;
}) {
  return (
    <button type="button" aria-expanded={expanded} disabled={disabled} onClick={onClick}
      className="flex min-h-8 w-full items-center gap-1.5 rounded-lg px-2 text-left text-12 text-[var(--text-tertiary)] outline-none hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]">
      <span>{label}</span>
      <ChevronDown size={12} className={cn('shrink-0 transition-transform duration-150', expanded && 'rotate-180')} />
    </button>
  );
}

function ActivityRows({
  items,
  pending,
  onOpen,
  onChange,
}: {
  items: readonly AgentBotActivityItem[];
  pending?: string;
  onOpen(item: AgentBotActivityItem): void;
  onChange(item: AgentBotActivityItem, action: 'archive' | 'restore' | 'closeout'): void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {items.map((item) => {
        const title = item.title || t('bots.activity.title');
        const executionCount = item.executionSessionCount ?? item.projects.length;
        const isArchived = item.archivedAt !== undefined;
        const canClose = !isArchived && item.canSupplement
          && (item.state === 'completed' || item.state === 'failed' || executionCount > 0);
        const archiveLabel = t(isArchived ? 'bots.activity.restore' : 'bots.activity.archive');
        const disabled = Boolean(pending || item.closeoutInProgress);
        return (
          <div key={item.rootId} className="flex flex-wrap items-center gap-1 rounded-lg px-1 py-0.5"
            data-agent-activity-state={item.state} data-agent-activity-archived={isArchived ? 'true' : undefined}>
            <button type="button"
              className={cn('flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1 text-left', ROW_BUTTON_CLASS)}
              onClick={() => onOpen(item)}>
              <span className="flex w-5 shrink-0 justify-center text-[var(--text-secondary)]"><ListTree size={16} aria-hidden /></span>
              <span title={title} className="min-w-0 flex-1 truncate text-13 leading-5 text-[var(--text-primary)]">{title}</span>
              <span className="shrink-0 whitespace-nowrap text-11 leading-4 text-[var(--text-tertiary)]">
                {t(isArchived ? 'bots.activity.archived' : `bots.activity.phase.${agentBotActivityPhase[item.state]}`)}
              </span>
              {executionCount > 0 && (
                <CountBadge count={executionCount} max={executionCount}
                  label={t('bots.activity.executionSessionCount', { count: executionCount })} />
              )}
            </button>
            <Tip text={archiveLabel}>
              <button type="button" aria-label={archiveLabel} disabled={disabled}
                className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--text-secondary)] enabled:hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]"
                onClick={() => onChange(item, isArchived ? 'restore' : 'archive')}>
                {isArchived ? <ArchiveRestore size={14} aria-hidden /> : <Archive size={14} aria-hidden />}
              </button>
            </Tip>
            {canClose && <button type="button" disabled={disabled}
              className="min-h-7 shrink-0 rounded-lg px-1.5 text-12 font-medium text-foreground enabled:hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)]"
              onClick={() => onChange(item, 'closeout')}>
              {t(item.closeout ? 'bots.activity.closeoutRetry' : 'bots.activity.closeout')}
            </button>}
            <div className="w-full empty:hidden">
              <AgentBotCloseoutProgress item={item} working={pending === item.rootId} />
            </div>
          </div>
        );
      })}
    </>
  );
}

function ActivityManagement({ botId, sessionId, onClose }: {
  botId: string;
  sessionId: string;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [historyLimit, setHistoryLimit] = useState(5);
  const activities = useAgentBotActivities(botId, sessionId, undefined, true);
  const history = useEarlierAgentBotActivities(sessionId, activities.rows ?? []);
  const archived = useAgentBotActivities(botId, sessionId, undefined, true, false, true);
  const archivedHistory = useEarlierAgentBotActivities(sessionId, archived.rows ?? [], true);
  const actions = useAgentBotActivityActions(sessionId, () => {
    activities.retry();
    archived.retry();
  });
  const open = (item: AgentBotActivityItem) => {
    onClose();
    void openActivity({ botId, sessionId }, item.rootId, item.title)
      .catch(() => toast.error(t('bots.dmThread.openFailed')));
  };
  const change = (item: AgentBotActivityItem, action: 'archive' | 'restore' | 'closeout') => {
    beginSidebarSelection();
    void actions.change(item, action);
  };
  const showMoreHistory = () => {
    const next = historyLimit + 5;
    if (archivedHistory.items.length < next && archivedHistory.canLoad) {
      void archivedHistory.loadOlder(archivedHistory.items.length + 5);
    }
    setHistoryLimit(next);
  };
  const visibleHistory = archivedHistory.items.slice(0, historyLimit);
  return (
    <div className="flex min-h-0 flex-col" data-glance-management="">
      <div className="flex shrink-0 items-center justify-between px-3 pb-1 pt-3">
        <h3 className="min-w-0 truncate text-13 font-medium">{t('bots.activity.title')}</h3>
      </div>
      <div data-testid="agent-bot-activity-management-list" className="min-h-0 max-h-80 overflow-y-auto overscroll-contain px-1.5 pb-1">
        <ActivityRows items={history.items} pending={actions.pending} onOpen={open} onChange={change} />
        {activities.failed ? (
          <button type="button" className="w-full rounded-lg px-2 py-1.5 text-left text-12 hover:bg-[var(--surface-hover)]"
            onClick={activities.retry}>
            {t('bots.activity.loadFailed')} · {t('bots.activity.retry')}
          </button>
        ) : !activities.rows ? (
          <p className="px-2 py-1.5 text-12 text-[var(--text-secondary)]">{t('bots.activity.loading')}</p>
        ) : history.items.length === 0 ? (
          <p className="px-2 py-1.5 text-12 text-[var(--text-secondary)]">{t('bots.activity.empty')}</p>
        ) : null}
        {history.canLoad && <MoreRow label={t(history.loading ? 'bots.activity.loading' : 'bots.glance.showMore')}
          expanded={false} disabled={history.loading}
          onClick={() => void history.loadOlder(history.items.length + 5)} />}
      </div>
      <div className="shrink-0 border-t border-[var(--border-default)] px-1.5 py-1">
        <MoreRow label={t('bots.activity.archiveHistory')} expanded={archiveOpen} onClick={() => setArchiveOpen(!archiveOpen)} />
        {archiveOpen && (
          <div data-testid="agent-bot-activity-archive-list" className="max-h-60 min-h-0 overflow-y-auto overscroll-contain">
            <ActivityRows items={visibleHistory} pending={actions.pending} onOpen={open} onChange={change} />
            {(archivedHistory.items.length > visibleHistory.length || archivedHistory.canLoad) && (
              <MoreRow label={t(archivedHistory.loading ? 'bots.activity.loading' : 'bots.glance.showMore')}
                expanded={false} disabled={archivedHistory.loading} onClick={showMoreHistory} />
            )}
            {archived.failed ? (
              <button type="button" className="w-full rounded-lg px-2 py-1.5 text-left text-12 hover:bg-[var(--surface-hover)]"
                onClick={archived.retry}>
                {t('bots.activity.loadFailed')} · {t('bots.activity.retry')}
              </button>
            ) : archived.rows && visibleHistory.length === 0 ? (
              <p className="px-2 py-1.5 text-12 text-[var(--text-secondary)]">{t('bots.activity.archiveEmpty')}</p>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

export function AgentBotActivitySwitcher({ botId, botName, sessionId, currentRootId, heading }: {
  botId: string;
  botName: string;
  sessionId: string;
  currentRootId: string;
  heading: string;
}) {
  const { t } = useTranslation();
  const [active, setActive] = useState(false);
  const [manage, setManage] = useState(false);
  const activities = useAgentBotActivities(botId, sessionId, undefined, active);
  const history = useEarlierAgentBotActivities(sessionId, activities.rows ?? []);
  const openActivityTab = (item: AgentBotActivityItem) => {
    void openActivity({ botId, sessionId }, item.rootId, item.title)
      .catch(() => toast.error(t('bots.dmThread.openFailed')));
  };
  return (
    <GlancePopover testId="agent-bot-activity-switcher" label={t('bots.activity.title')} triggerTitle={heading}
      onVisibleChange={(visible) => { setActive(visible); if (!visible) setManage(false); }}>
      {(close, pin) => manage ? (
        <ActivityManagement botId={botId} sessionId={sessionId}
          onClose={() => { close(); setManage(false); }} />
      ) : (
        <GlanceChoices heading={(botName || t('bots.activity.title')) + ' · ' + t('bots.activity.title')}
          empty={activities.failed
            ? <button type="button" onClick={activities.retry}>{t('bots.activity.retry')}</button>
            : t(activities.rows ? 'bots.activity.empty' : 'bots.activity.loading')}
          more={history.canLoad && <MoreRow label={t(history.loading ? 'bots.activity.loading' : 'bots.glance.showMore')}
            expanded={false} disabled={history.loading}
            onClick={() => void history.loadOlder(history.items.length + 5)} />}
          choices={history.items.map((item) => ({
            id: item.rootId,
            label: item.title || t('bots.activity.title'),
            phase: agentBotActivityPhase[item.state],
            selected: item.rootId === currentRootId,
            onSelect: () => {
              close();
              openActivityTab(item);
            },
          }))}
          onAll={() => {
            pin();
            setManage(true);
          }} />
      )}
    </GlancePopover>
  );
}
