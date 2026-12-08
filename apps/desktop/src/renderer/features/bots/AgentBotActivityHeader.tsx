import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentBotActivityArchiveRequest, AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { AgentBotCloseoutProgress } from './AgentBotActivityWorkspace';

export function AgentBotActivityHeader({ activity, heading, pending, onAction, executions }: {
  activity: AgentBotActivityItem;
  heading: string;
  pending?: string;
  onAction(action: AgentBotActivityArchiveRequest['action']): void;
  executions?: ReactNode;
}) {
  const { t } = useTranslation();
  const archived = activity.archivedAt !== undefined;
  const canClose = !archived && activity.canSupplement
    && (activity.state === 'completed' || activity.state === 'failed' || (activity.executionSessionCount ?? activity.projects.length) > 0);
  const disabled = Boolean(pending || activity.closeoutInProgress);
  return <header className="shrink-0 border-b border-[var(--border-default)]" data-testid="agent-bot-activity-header">
    <div className="flex h-10 min-w-0 items-center gap-1 px-2">
      <h2 className="min-w-0 flex-1 truncate px-1 text-13 font-medium" title={heading}>{heading}</h2>
      <div className="flex shrink-0 items-center gap-1">
        {executions}
        {(archived || canClose) && <button type="button" disabled={disabled}
          className="min-h-8 max-w-24 truncate rounded-lg px-2 text-12 text-[var(--text-secondary)] enabled:hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]"
          title={t(archived ? 'bots.activity.restore' : 'bots.activity.archive')}
          onClick={() => onAction(archived ? 'restore' : 'archive')}>
          {t(archived ? 'bots.activity.restore' : 'bots.activity.archive')}
        </button>}
        {canClose && <button type="button" disabled={disabled}
          className="min-h-8 max-w-28 truncate rounded-lg bg-[var(--surface-chip)] px-2.5 text-12 font-medium text-foreground enabled:hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]"
          title={t(activity.closeout ? 'bots.activity.closeoutRetry' : 'bots.activity.closeout')}
          onClick={() => onAction('closeout')}>
          {t(activity.closeout ? 'bots.activity.closeoutRetry' : 'bots.activity.closeout')}
        </button>}
      </div>
    </div>
    <AgentBotCloseoutProgress item={activity} working={pending === activity.rootId} />
  </header>;
}
