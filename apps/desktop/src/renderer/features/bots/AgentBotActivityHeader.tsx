import type { ReactNode } from 'react';
import { ArrowLeft, CornerUpRight, Ellipsis, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { AgentBotActivityArchiveRequest, AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { localizeSubscriptionAccountError } from '@cindy/maker-shared/error-redaction';
import { agentBotActivityVisualStatus } from './agentBotActivityPresentation';
import {
  extractGoalProjects,
  goalBadgeClassName,
  goalStatusLabelKey,
  goalStatusTone,
  resolveGoalStatusKind,
} from './agentBotGoalPresentation';
import { AgentBotCloseoutProgress } from './AgentBotActivityWorkspace';
import { BotRelativeTimestamp } from './BotRelativeTimestamp';
import { BotTaskStatusIcon } from './BotTaskStatusIcon';

const actionClass = 'inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1 rounded-lg px-1.5 text-12 text-[var(--text-secondary)] transition-colors enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]';

export function AgentBotActivityHeader({ activity, heading, pending, onAction, titleControl, onBack, onClose, onSupplement, onConversation, onOpenSource, onOpenResult }: {
  activity: AgentBotActivityItem;
  heading: string;
  pending?: string;
  onAction(action: AgentBotActivityArchiveRequest['action']): void;
  titleControl?: ReactNode;
  onBack?: () => void;
  onClose?: () => void;
  onSupplement(): void;
  onConversation?: () => void;
  onOpenSource(): void;
  onOpenResult(): void;
}) {
  const { t, i18n } = useTranslation();
  const archived = activity.archivedAt !== undefined;
  const kind = resolveGoalStatusKind(activity);
  const statusLabel = t(goalStatusLabelKey(kind, activity));
  const visualStatus = kind === 'blocked' ? 'error'
    : kind === 'waiting_system' || kind === 'pending_delivery' || kind === 'retrying' ? 'running'
      : agentBotActivityVisualStatus[activity.state];
  const projects = extractGoalProjects(activity);
  const lifecyclePending = !archived && activity.lifecycle !== undefined
    && ['pending', 'cleaning', 'archiving'].includes(activity.lifecycle.phase);
  const lifecycleFailed = !archived && activity.lifecycle?.phase === 'failed';
  const canClose = !archived && kind !== 'waiting_system' && activity.canSupplement;
  const disabled = Boolean(pending || activity.closeoutInProgress || lifecyclePending);
  const count = activity.executionSessionCount ?? activity.projects.length;
  const result = activity.transcript?.latestResult;
  const failureReason = kind !== 'waiting_system' && activity.state === 'failed' && activity.failureReason
    ? localizeSubscriptionAccountError(activity.failureReason, t, i18n?.resolvedLanguage ?? i18n?.language) ?? activity.failureReason
    : undefined;
  const hasMenu = canClose || Boolean(activity.sourceClientId || result || onConversation);
  return <header className="shrink-0 border-b border-[var(--border-default)] [container-type:inline-size]" data-testid="agent-bot-activity-header">
    <div className="flex min-h-10 min-w-0 flex-wrap items-center gap-1 px-2">
      {onBack && (
        <button type="button" onClick={onBack}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-12 font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
          <ArrowLeft size={13} aria-hidden />
          <span className="whitespace-nowrap">{t('rightSidebar.backgroundTasks.back')}</span>
        </button>
      )}
      <div className="min-w-0 flex-1" />
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-0.5">
        {!archived && activity.canSupplement && (
          <Tip text={t('bots.duplex.supplementInMain')}>
            <button type="button" aria-label={t('bots.duplex.supplementInMain')} disabled={disabled}
              onClick={onSupplement} className={actionClass}>
              <CornerUpRight size={14} aria-hidden />
              <span className="hidden whitespace-nowrap [@container(min-width:410px)]:inline">
                {t('bots.duplex.supplementInMain')}
              </span>
            </button>
          </Tip>
        )}
        {archived && (
          <button type="button" disabled={disabled} onClick={() => onAction('restore')}
            className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-12 font-medium text-[var(--text-primary)] transition-colors enabled:hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]">
            {t('bots.activity.restore')}
          </button>
        )}
        {canClose && (
          <button type="button" disabled={disabled} onClick={() => onAction('closeout')}
            className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-lg bg-[var(--surface-chip)] px-2 text-12 font-medium text-foreground transition-colors enabled:hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]">
            {t(kind === 'blocked' || lifecycleFailed || lifecyclePending
              ? 'bots.activity.closeoutRetry' : 'bots.activity.closeout')}
          </button>
        )}
        {hasMenu && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={t('ccAgent.sessionHeader.moreActions')} className={actionClass}>
                <Ellipsis size={15} aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {onConversation && <DropdownMenuItem onSelect={onConversation}>{t('bots.activity.conversation')}</DropdownMenuItem>}
              {!archived && canClose && <DropdownMenuItem onSelect={() => onAction('archive')}>
                {t('bots.activity.archive')}
              </DropdownMenuItem>}
              {canClose && (activity.sourceClientId || result) && <DropdownMenuSeparator />}
              {activity.sourceClientId && <DropdownMenuItem onSelect={onOpenSource}>
                {t('bots.activity.openSourceMessage')}
              </DropdownMenuItem>}
              {result && <DropdownMenuItem onSelect={onOpenResult}>
                {t('bots.activity.openDeliveredResult')}
              </DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {onClose && (
          <Tip text={t('bots.activity.closeDetail')}>
            <button
              type="button"
              data-testid="agent-bot-goal-drawer-close"
              aria-label={t('bots.activity.closeDetail')}
              onClick={onClose}
              className={actionClass}
            >
              <X size={15} aria-hidden />
            </button>
          </Tip>
        )}
      </div>
    </div>
    <div className="px-3 pb-2.5">
      <h2 className="text-14 font-semibold leading-[1.36] text-[var(--text-primary)] [&_button]:font-semibold">
        {titleControl ?? <span className="line-clamp-2 break-words" title={heading}>{heading}</span>}
      </h2>
      <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-12 leading-[1.4] text-[var(--text-secondary-mid)]">
        <span
          data-testid="agent-bot-activity-status-badge"
          data-goal-status-kind={kind}
          className={cn(
            'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-11 font-medium',
            goalBadgeClassName(goalStatusTone(kind)),
          )}
        >
          <BotTaskStatusIcon status={visualStatus} size={10} />
          <span>{statusLabel}</span>
        </span>
        {projects.map(project => (
          <span
            key={project.key}
            className="inline-block max-w-full truncate rounded bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 text-[var(--text-secondary)]"
          >
            {project.label}
          </span>
        ))}
        {count > 0 && (
          <span className="shrink-0 tabular-nums">{t('bots.activity.executionSessionCount', { count })}</span>
        )}
        <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">
          <BotRelativeTimestamp timestampAt={activity.updatedAt} working={activity.state === 'running'} />
        </span>
        {!archived && !!activity.queuedInputs && (
          <span className="shrink-0 tabular-nums">{t('bots.activity.queuedSupplements', { count: activity.queuedInputs })}</span>
        )}
      </div>
      {failureReason && <p data-agent-bot-activity-failure title={failureReason}
        className="mt-1 line-clamp-2 break-words text-12 leading-[1.4] text-[var(--error-fg)]">{failureReason}</p>}
    </div>
    <AgentBotCloseoutProgress item={activity} working={pending === activity.rootId} />
  </header>;
}
