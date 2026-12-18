import type { ReactNode } from 'react';
import { ArrowLeft, CornerUpRight, Ellipsis } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import type { AgentBotActivityArchiveRequest, AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { localizeSubscriptionAccountError } from '@cindy/maker-shared/error-redaction';
import { agentBotActivityVisualStatus } from './agentBotActivityPresentation';
import { AgentBotCloseoutProgress, agentBotActivityPhase } from './AgentBotActivityWorkspace';
import { BotTaskStatusIcon } from './BotTaskStatusIcon';

const actionClass = 'inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1 rounded-lg px-1.5 text-12 text-[var(--text-secondary)] transition-colors enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]';

export function AgentBotActivityHeader({ activity, heading, pending, onAction, titleControl, onBack, onSupplement, onConversation, onOpenSource, onOpenResult }: {
  activity: AgentBotActivityItem;
  heading: string;
  pending?: string;
  onAction(action: AgentBotActivityArchiveRequest['action']): void;
  titleControl?: ReactNode;
  onBack?: () => void;
  onSupplement(): void;
  onConversation?: () => void;
  onOpenSource(): void;
  onOpenResult(): void;
}) {
  const { t, i18n } = useTranslation();
  const archived = activity.archivedAt !== undefined;
  const lifecyclePending = !archived && activity.lifecycle !== undefined
    && ['pending', 'cleaning', 'archiving'].includes(activity.lifecycle.phase);
  const lifecycleFailed = !archived && activity.lifecycle?.phase === 'failed';
  const canClose = !archived && activity.canSupplement;
  const disabled = Boolean(pending || activity.closeoutInProgress || lifecyclePending);
  const phase = t(`bots.activity.phase.${agentBotActivityPhase[activity.state]}`);
  const activityLabel = archived ? t('bots.activity.archivedStatusDetail', { phase })
    : lifecycleFailed ? t('bots.activity.lifecycleArchiveFailed')
    : lifecyclePending ? t('bots.activity.lifecyclePending') : phase;
  const count = activity.executionSessionCount ?? activity.projects.length;
  const result = activity.transcript?.latestResult;
  const failureReason = activity.state === 'failed' && activity.failureReason
    ? localizeSubscriptionAccountError(activity.failureReason, t, i18n?.resolvedLanguage ?? i18n?.language) ?? activity.failureReason
    : undefined;
  const hasMenu = canClose || Boolean(activity.sourceClientId || result || onConversation);
  return <header className="shrink-0 border-b border-[var(--border-default)] [container-type:inline-size]" data-testid="agent-bot-activity-header">
    <div className="flex min-h-10 min-w-0 items-center gap-1 px-2">
      {onBack && (
        <button type="button" onClick={onBack}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-12 font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
          <ArrowLeft size={13} aria-hidden />
          <span className="whitespace-nowrap">{t('rightSidebar.backgroundTasks.back')}</span>
        </button>
      )}
      <div className="min-w-0 flex-1" />
      <div className="flex shrink-0 items-center justify-end gap-0.5">
        {!archived && activity.canSupplement && (
          <Tip text={t('bots.duplex.supplementInMain')}>
            <button type="button" aria-label={t('bots.duplex.supplementInMain')} disabled={disabled}
              onClick={onSupplement} className={actionClass}>
              <CornerUpRight size={14} aria-hidden />
              <span className="whitespace-nowrap">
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
            {t(activity.closeout && activity.closeout.phase !== 'completed' || lifecycleFailed || lifecyclePending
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
      </div>
    </div>
    <div className="px-3 pb-2">
      <h2 className="text-14 font-semibold leading-[1.36] text-[var(--text-primary)] [&_button]:font-semibold">
        {titleControl ?? <span className="line-clamp-2 break-words" title={heading}>{heading}</span>}
      </h2>
      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 leading-[1.4] text-12 text-[var(--text-secondary-mid)]">
        <BotTaskStatusIcon status={agentBotActivityVisualStatus[activity.state]} size={11} />
        <span className="font-medium text-[var(--text-primary)]">{activityLabel}</span>
        {count > 0 && <>
          <span aria-hidden>·</span>
          <span>{t('bots.activity.executionSessionCount', { count })}</span>
        </>}
        {!archived && !!activity.queuedInputs && <>
          <span aria-hidden>·</span>
          <span>{t('bots.activity.queuedSupplements', { count: activity.queuedInputs })}</span>
        </>}
      </div>
      {failureReason && <p data-agent-bot-activity-failure title={failureReason}
        className="mt-1 line-clamp-2 break-words text-12 leading-[1.4] text-[var(--error-fg)]">{failureReason}</p>}
    </div>
    <AgentBotCloseoutProgress item={activity} working={pending === activity.rootId} />
  </header>;
}
