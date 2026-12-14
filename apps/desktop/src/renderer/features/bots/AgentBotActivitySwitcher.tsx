import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { agentBotActivityPhase, useEarlierAgentBotActivities } from './AgentBotActivityWorkspace';
import { GlanceChoices, GlancePopover } from './GlancePicker';
import { useAgentBotActivities } from './useAgentBotActivities';

function MoreRow({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick(): void }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick}
      className="flex min-h-8 w-full items-center gap-1.5 rounded-lg px-2 text-left text-12 text-[var(--text-tertiary)] outline-none hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]">
      <span>{label}</span>
      <ChevronDown size={12} className="shrink-0" aria-hidden />
    </button>
  );
}

export function AgentBotActivitySwitcher({ botId, botName, sessionId, currentRootId, current, heading, onSelect, onViewAll }: {
  botId: string;
  botName: string;
  sessionId: string;
  currentRootId: string;
  current?: AgentBotActivityItem;
  heading: string;
  onSelect(activity: AgentBotActivityItem): void;
  onViewAll(): void;
}) {
  const { t } = useTranslation();
  const [active, setActive] = useState(false);
  const activities = useAgentBotActivities(botId, sessionId, undefined, active);
  const history = useEarlierAgentBotActivities(sessionId, activities.rows ?? []);
  const rows = current && !history.items.some(item => item.rootId === current.rootId)
    ? [current, ...history.items]
    : history.items;
  return (
    <GlancePopover testId="agent-bot-activity-switcher" label={t('bots.activity.title')} triggerTitle={heading}
      onVisibleChange={setActive}>
      {(close) => (
        <GlanceChoices heading={botName ? botName + ' · ' + t('bots.activity.title') : t('bots.activity.title')}
          empty={activities.failed
            ? <button type="button" onClick={activities.retry}>{t('bots.activity.retry')}</button>
            : t(activities.rows ? 'bots.activity.empty' : 'bots.activity.loading')}
          more={history.canLoad && <MoreRow label={t(history.loading ? 'bots.activity.loading' : 'bots.glance.showMore')}
            disabled={history.loading}
            onClick={() => void history.loadOlder(history.items.length + 5)} />}
          choices={rows.map((item) => ({
            id: item.rootId,
            label: item.title || t('bots.activity.title'),
            phase: item.archivedAt === undefined && item.lifecycle
              && ['pending', 'cleaning', 'archiving'].includes(item.lifecycle.phase) ? 'working'
              : item.archivedAt === undefined && item.lifecycle?.phase === 'failed' ? 'failed'
                : agentBotActivityPhase[item.state],
            selected: item.rootId === currentRootId,
            onSelect: () => {
              close();
              onSelect(item);
            },
          }))}
          onAll={() => {
            close();
            onViewAll();
          }} />
      )}
    </GlancePopover>
  );
}
