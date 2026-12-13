import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AgentBotActivityArchiveRequest, AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { AgentBotCloseoutProgress, agentBotActivityPhase } from './AgentBotActivityWorkspace';

export function AgentBotActivityHeader({ activity, heading, pending, onAction, titleControl, onBack, onSupplement, inspection, onInspect, onOpenSource, inspectionDetails }: {
  activity: AgentBotActivityItem;
  heading: string;
  pending?: string;
  onAction(action: AgentBotActivityArchiveRequest['action']): void;
  titleControl?: ReactNode;
  onBack?: () => void;
  onSupplement(): void;
  inspection?: 'status' | 'results';
  onInspect(mode: 'status' | 'results'): void;
  onOpenSource(): void;
  inspectionDetails?: ReactNode;
}) {
  const { t } = useTranslation();
  const archived = activity.archivedAt !== undefined;
  const canClose = !archived && activity.canSupplement
    && (activity.state === 'completed' || activity.state === 'failed' || (activity.executionSessionCount ?? activity.projects.length) > 0);
  const disabled = Boolean(pending || activity.closeoutInProgress);
  const phase = t(`bots.activity.phase.${agentBotActivityPhase[activity.state]}`);
  const activityLabel = archived ? t('bots.activity.archivedStatusDetail', { phase }) : phase;
  const inspectionAction = 'min-h-7 rounded px-1.5 underline hover:bg-[var(--surface-hover)] focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]';
  return <header className="shrink-0 border-b border-[var(--border-default)] [container-type:inline-size]" data-testid="agent-bot-activity-header">
    <div className="flex min-h-10 min-w-0 items-center gap-1 px-2 [@container(max-width:480px)]:flex-wrap [@container(max-width:480px)]:pt-1">
      <div className="flex min-w-0 flex-1 items-center gap-0.5 [@container(max-width:480px)]:basis-full">
        {onBack && (
          <button type="button" onClick={onBack}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-12 font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
            <ArrowLeft size={13} aria-hidden />
            <span className="whitespace-nowrap">{t('rightSidebar.backgroundTasks.back')}</span>
          </button>
        )}
        <h2 className="flex min-w-0 flex-1 items-center px-1 text-13 font-medium">
          {titleControl ?? <span className="min-w-0 truncate" title={heading}>{heading}</span>}
        </h2>
      </div>
      <div className="ml-auto flex min-w-0 max-w-full items-center justify-end gap-1">
        {(archived || canClose) && <button type="button" disabled={disabled}
          className="min-h-8 min-w-0 max-w-24 break-words rounded-lg px-1.5 text-12 leading-tight text-[var(--text-secondary)] enabled:hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]"
          title={t(archived ? 'bots.activity.restore' : 'bots.activity.archive')}
          onClick={() => onAction(archived ? 'restore' : 'archive')}>
          {t(archived ? 'bots.activity.restore' : 'bots.activity.archive')}
        </button>}
        {canClose && <button type="button" disabled={disabled}
          className="min-h-8 min-w-0 max-w-28 break-words rounded-lg bg-[var(--surface-chip)] px-2 text-12 leading-tight font-medium text-foreground enabled:hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]"
          title={t(activity.closeout ? 'bots.activity.closeoutRetry' : 'bots.activity.closeout')}
          onClick={() => onAction('closeout')}>
          {t(activity.closeout ? 'bots.activity.closeoutRetry' : 'bots.activity.closeout')}
        </button>}
        {!archived && activity.canSupplement && <button type="button" disabled={disabled}
          onClick={onSupplement}
          className="min-h-8 min-w-0 max-w-28 break-words rounded-lg px-1.5 text-12 leading-tight text-[var(--text-secondary)] enabled:hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]">
          {t(activity.sessionId ? 'bots.duplex.supplementAtBottom' : 'bots.duplex.supplementInMain')}
        </button>}
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-2 pb-1 text-12 text-[var(--text-secondary)]">
      <div className="flex flex-wrap items-center gap-x-2 px-1" role="status">
        <span>{activityLabel}</span>
        {!!activity.queuedInputs && <span>{t('bots.activity.queuedSupplements', { count: activity.queuedInputs })}</span>}
        {activity.transcript?.latestResult && <span>{t('bots.activity.resultDelivered')}</span>}
      </div>
      <button type="button" className={inspectionAction} aria-expanded={inspection === 'status'} onClick={() => onInspect('status')}>
        {t('bots.activity.inspectStatus')}
      </button>
      <button type="button" className={inspectionAction} aria-expanded={inspection === 'results'} onClick={() => onInspect('results')}>
        {t('bots.activity.inspectResults')}
      </button>
      {activity.sourceClientId && <button type="button" className={inspectionAction} onClick={onOpenSource}>
        {t('bots.activity.openSourceMessage')}
      </button>}
    </div>
    {inspectionDetails}
    <AgentBotCloseoutProgress item={activity} working={pending === activity.rootId} />
  </header>;
}
