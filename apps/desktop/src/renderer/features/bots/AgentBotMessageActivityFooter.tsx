import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { ChevronDown, ChevronUp, Target } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { localizeSubscriptionAccountError } from '@cindy/maker-shared/error-redaction';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { agentBotRoutingIssues, parallelBuddyTargets, type AgentBotInputTarget, type ParallelBuddyMeta } from '../../../shared/buddyParallelDm';
import { openActivity } from './AgentBotActivityWorkspace';

type ActivitySummaries = ReadonlyMap<string, AgentBotActivityItem>;

interface ActivityTarget extends AgentBotInputTarget {
  supplement?: boolean;
}

export function agentBotMessageActivityTargets(meta: ParallelBuddyMeta, clientId: string, supplementRootId?: string): ActivityTarget[] {
  const targets = new Map<string, ActivityTarget>();
  if (meta.state !== 'accepted') {
    for (const target of parallelBuddyTargets(meta)) {
      if (target.state === 'accepted') continue;
      if (!meta.targets && target.rootId === clientId && (target.state === 'failed' || target.state === 'interrupted')) continue;
      targets.set(target.rootId, target);
    }
  }
  if (supplementRootId) {
    targets.set(supplementRootId, {
      ...targets.get(supplementRootId),
      rootId: supplementRootId,
      state: targets.get(supplementRootId)?.state ?? meta.state,
      supplement: true,
    });
  }
  return [...targets.values()];
}

function inputStatus(target: AgentBotInputTarget) {
  if (target.pausedAtStartup) return 'bots.activity.phase.queued';
  if (target.state === 'failed') return 'bots.duplex.inputFailed';
  if (target.state === 'interrupted') return 'bots.duplex.unconfirmed';
  if (target.state === 'running' || (target.state === 'completed' && target.silent)) {
    if (target.executionAction === 'continued') return 'bots.duplex.continued';
    if (target.executionAction === 'dispatched' || target.delegated) return 'bots.duplex.dispatched';
    if (target.state === 'completed') return 'bots.duplex.handledSilently';
    return target.deliveredToActivity ? 'bots.duplex.processing' : 'bots.activity.phase.queued';
  }
}

export function AgentBotReplyPending({ avatar, botId, sessionId, inputId, processing }: {
  avatar?: ReactNode;
  botId: string;
  sessionId: string;
  inputId: string;
  processing: boolean;
}) {
  const { t } = useTranslation();
  const [replying, setReplying] = useState(false);
  useEffect(() => {
    if (processing) return;
    return window.electronAPI.maker.onBuddyActivityChanged((event, stamp) => {
      const preview = event.replyPreview;
      if (event.botId !== botId || preview?.sessionId !== sessionId || preview.inputId !== inputId
        || !isDataOwnerPushCurrent(stamp)) return;
      if (preview.text) setReplying(true);
    });
  }, [botId, sessionId, inputId, processing]);
  const label = processing ? t('ccAgent.agentStatus.processing')
    : replying ? t('ccAgent.agentStatus.replying') : t('ccAgent.agentStatus.thinking');
  return <div role="status" data-agent-bot-pending-reply="" data-chat-copy-exclude {...{ [SHARE_EXCLUDE_ATTR]: '' }}
    className="mt-3.5 flex select-none items-center gap-2.5 text-13 text-[var(--text-secondary)]">
    {avatar && <span aria-hidden className="inline-flex shrink-0">{avatar}</span>}
    <span className="inline-flex items-baseline gap-1">
      {label.replace(/(?:…|\.{3})$/, '')}
      <span aria-hidden className="inline-flex gap-0.5">
        {[0, 150, 300].map(delay => <span key={delay} className="size-[3px] rounded-full bg-current motion-safe:animate-pulse"
          style={{ animationDelay: delay + 'ms' }} />)}
      </span>
    </span>
  </div>;
}

const activityFooterRevealClass = 'pointer-events-none opacity-0 transition-opacity duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] focus-within:pointer-events-auto focus-within:opacity-100 group-hover/message:pointer-events-auto group-hover/message:opacity-100 motion-reduce:transition-none [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100';

function ActivityFooter({ children, align, wrap, revealOnHover, ref }: {
  ref?: Ref<HTMLDivElement>;
  children: ReactNode;
  align: 'start' | 'end';
  wrap?: boolean;
  revealOnHover?: boolean;
}) {
  return <div
    ref={ref}
    data-agent-bot-activity-footer=""
    data-chat-copy-exclude
    {...{ [SHARE_EXCLUDE_ATTR]: '' }}
    className={cn('flex min-w-0 select-none items-center gap-1 text-12 text-[var(--text-secondary)]',
      wrap ? 'min-h-6 flex-wrap' : 'h-6', align === 'end' ? 'justify-end' : 'justify-start',
      revealOnHover && activityFooterRevealClass)}
  >{children}</div>;
}

const activityIconButtonClass = 'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] aria-expanded:bg-[var(--surface-hover)] aria-expanded:text-foreground';
const activityTitleButtonClass = 'inline-flex h-6 min-w-0 max-w-[min(40rem,70vw)] items-center justify-start gap-1.5 rounded-md px-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] aria-expanded:bg-[var(--surface-hover)] aria-expanded:text-foreground';

type ReplyLinkProps = {
  botId: string; sessionId: string; rootId: string; speakerLabel?: string;
};

function ActivityReplyButton({ botId, sessionId, rootId, speakerLabel }: ReplyLinkProps) {
  const { t } = useTranslation();
  const action = t('bots.duplex.viewActivity');
  const label = speakerLabel ? action + ' · ' + speakerLabel : action;
  return <button type="button" className={speakerLabel ? activityTitleButtonClass : activityIconButtonClass}
    aria-label={label} title={label} onClick={event => {
      void openActivity({ botId, sessionId }, rootId).catch(() => toast.error(t('bots.dmThread.openFailed')));
      event.currentTarget.blur();
    }}>
    <Target size={14} aria-hidden />
    {speakerLabel && <span className="min-w-0 max-w-[min(28rem,60vw)] truncate text-left" title={speakerLabel}>{speakerLabel}</span>}
  </button>;
}

export function AgentBotActivityReplyLink(props: ReplyLinkProps) {
  return <ActivityFooter align="start" revealOnHover>
    <ActivityReplyButton {...props} />
  </ActivityFooter>;
}

type LaunchedGoalProps = {
  botId: string;
  sessionId: string;
  goals: readonly { rootId: string; title?: string }[];
};

export function AgentBotLaunchedGoals(props: LaunchedGoalProps) {
  const first = props.goals[0];
  if (!first) return null;
  if (props.goals.length === 1) {
    return <AgentBotActivityReplyLink botId={props.botId} sessionId={props.sessionId} rootId={first.rootId} speakerLabel={first.title} />;
  }
  return <MultipleLaunchedGoals {...props} />;
}

function MultipleLaunchedGoals({ botId, sessionId, goals }: LaunchedGoalProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const footerRef = useRef<HTMLDivElement>(null);
  const first = goals[0];

  useEffect(() => {
    const footer = footerRef.current;
    if (!expanded || !footer || window.matchMedia?.('(hover: none)').matches) return;
    const message = footer.closest('[class~="group/message"]');
    if (!message) return;
    const onLeave = () => {
      if (!footer.contains(document.activeElement)) setExpanded(false);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && footer.contains(event.relatedTarget)) return;
      if (!message.matches(':hover')) setExpanded(false);
    };
    message.addEventListener('pointerleave', onLeave);
    footer.addEventListener('focusout', onFocusOut);
    return () => {
      message.removeEventListener('pointerleave', onLeave);
      footer.removeEventListener('focusout', onFocusOut);
    };
  }, [expanded]);

  const label = t('bots.duplex.viewActivities', { total: goals.length });
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return <ActivityFooter ref={footerRef} align="start" wrap revealOnHover>
    <div className="flex min-w-0 max-w-full items-center">
      <ActivityReplyButton botId={botId} sessionId={sessionId} rootId={first.rootId} speakerLabel={first.title} />
      <button type="button" className={activityIconButtonClass} aria-label={label} title={label}
        aria-expanded={expanded} onClick={event => {
          setExpanded(value => !value);
          if (event.detail > 0) event.currentTarget.blur();
        }}>
        <Chevron size={14} aria-hidden />
      </button>
    </div>
    {expanded && goals.slice(1).map(goal => <ActivityReplyButton key={goal.rootId} botId={botId}
      sessionId={sessionId} rootId={goal.rootId} speakerLabel={goal.title} />)}
  </ActivityFooter>;
}

export function AgentBotUserActivityFooter({ meta, clientId, supplementRootId, botId, sessionId, summaries, canRetryRouting }: {
  meta: ParallelBuddyMeta;
  clientId: string;
  supplementRootId?: string;
  botId?: string;
  sessionId?: string;
  summaries?: ActivitySummaries;
  canRetryRouting?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const routingFailure = meta.state === 'failed' ? meta.routingFailure : undefined;
  if (routingFailure && agentBotRoutingIssues.includes(routingFailure.issue)) {
    return <ActivityFooter align="end" wrap>
      <span role="status" className="min-w-0 break-words text-[var(--error-fg)]">
        {t('bots.activity.routingFailure.' + routingFailure.issue)}
      </span>
      {canRetryRouting && sessionId && <Button type="button" variant="secondary" size="xs" compact
        loading={retrying} onClick={async () => {
          setRetrying(true);
          try {
            await window.electronAPI.maker.input.sendParallelBuddy(sessionId, { retryClientId: clientId, failureId: routingFailure.id });
          } catch {
            toast.error(t('bots.duplex.sendFailed'));
          } finally {
            setRetrying(false);
          }
        }}>{t('bots.retry')}</Button>}
    </ActivityFooter>;
  }
  const targets = agentBotMessageActivityTargets(meta, clientId, supplementRootId);
  const language = i18n?.resolvedLanguage ?? i18n?.language;
  const entries = targets.map(target => {
    const reason = target.state === 'failed' && target.failureReason
      ? localizeSubscriptionAccountError(target.failureReason, t, language) ?? target.failureReason
      : undefined;
    return {
      target,
      title: summaries?.get(target.rootId)?.title || target.speakerLabel || target.new?.goal,
      archived: summaries?.get(target.rootId)?.archivedAt !== undefined,
      status: inputStatus(meta.pausedAtStartup ? { ...target, pausedAtStartup: true } : target),
      failureReason: reason,
    };
  });
  const primary = entries[0];
  const multi = entries.length > 1;
  const abnormal = entries.find(entry => entry.target.state === 'failed' || entry.target.state === 'interrupted');
  const failed = (abnormal?.target.state ?? meta.state) === 'failed';
  const interrupted = (abnormal?.target.state ?? meta.state) === 'interrupted';
  const status = abnormal?.status ?? entries.find(entry => entry.status)?.status ?? (
    failed ? 'bots.duplex.inputFailed'
      : interrupted ? 'bots.duplex.unconfirmed'
      : meta.state === 'accepted' && meta.routingOutcome === 'classifying' ? 'bots.duplex.processing'
      : !primary || !botId || !sessionId ? undefined
      : primary.archived && !multi ? 'bots.activity.archived'
      : undefined
  );
  const rawFailureReason = failed || interrupted ? (abnormal?.target.failureReason ?? meta.failureReason) : undefined;
  const failureReason = rawFailureReason
    ? localizeSubscriptionAccountError(rawFailureReason, t, language) ?? rawFailureReason
    : undefined;
  const canOpen = Boolean(botId && sessionId && primary);
  const action = multi ? t('bots.duplex.viewActivities', { total: entries.length })
    : t(primary?.target.supplement ? 'bots.duplex.supplementActivity' : 'bots.duplex.viewActivity');
  const title = multi ? undefined : primary?.title;
  const buttonTitle = multi
    ? [action, ...entries.map((entry, index) => entry.title || (t('bots.activity.title') + ' ' + (index + 1)))].join('\n')
    : title ? action + ' · ' + title : action;
  const open = (entry: typeof primary) => {
    if (!botId || !sessionId || !entry) return;
    void openActivity({ botId, sessionId }, entry.target.rootId, entry.title).catch(() => toast.error(t('bots.dmThread.openFailed')));
  };

  return <ActivityFooter align="end" revealOnHover>
    {canOpen && <Popover open={multi && expanded} onOpenChange={setExpanded}>
      <PopoverTrigger asChild>
        <button type="button" className={title ? activityTitleButtonClass : activityIconButtonClass}
          aria-haspopup={multi ? 'dialog' : undefined}
          aria-expanded={multi ? expanded : undefined}
          aria-label={multi ? action : buttonTitle}
          title={buttonTitle}
          onClick={event => {
            if (multi) return;
            event.preventDefault();
            open(primary);
            event.currentTarget.blur();
          }}>
          <Target size={14} aria-hidden />
          {title && <span className="min-w-0 max-w-[min(28rem,60vw)] truncate text-left" title={title}>{title}</span>}
        </button>
      </PopoverTrigger>
      {multi && <PopoverContent align="end" aria-label={action}
        className="max-h-[var(--radix-popover-content-available-height)] max-w-[var(--radix-popover-content-available-width)] overflow-y-auto p-1.5">
        {entries.map((entry, index) => (
          <button key={entry.target.rootId} type="button"
            className="flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--surface-hover)] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
            onClick={event => { setExpanded(false); open(entry); event.currentTarget.blur(); }}>
            <span className="break-words text-13">{entry.title || (t('bots.activity.title') + ' ' + (index + 1))}</span>
            <span className={cn('text-12', entry.failureReason ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}>{[
              entry.target.supplement ? t('bots.duplex.supplementActivity') : null,
              entry.archived ? t('bots.activity.archived') : null,
              entry.status ? t(entry.status) : null,
              entry.failureReason ?? null,
            ].filter(Boolean).join(' · ')}</span>
          </button>
        ))}
      </PopoverContent>}
    </Popover>}
    {failureReason && <span data-agent-bot-failure-reason title={failureReason}
      className="min-w-0 max-w-[55%] truncate text-11 text-[var(--error-fg)]">{failureReason}</span>}
  </ActivityFooter>;
}
