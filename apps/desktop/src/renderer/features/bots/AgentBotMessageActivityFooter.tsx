import { useEffect, useState, type ReactNode } from 'react';
import { isDataOwnerPushStampCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { AlertCircle, Check, ChevronDown, Target } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { ChatBubble, CHAT_BUBBLE_COLUMN_CLASS } from '@/components/chat/ChatBubble';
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

export function AgentBotReplyPreview({ botId, sessionId, inputId, typing, avatar }: {
  botId: string; sessionId: string; inputId: string; typing?: boolean; avatar?: ReactNode;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState<string>();
  useEffect(() => {
    const offOwner = subscribeDataOwnerGeneration(() => setText(undefined));
    const off = window.electronAPI?.maker?.onBuddyActivityChanged?.((event, stamp) => {
      const preview = event.replyPreview;
      if (!preview || event.botId !== botId || preview.sessionId !== sessionId || preview.inputId !== inputId
        || !isDataOwnerPushStampCurrent(stamp)) return;
      setText(preview.text);
    });
    return () => {
      offOwner();
      off?.();
    };
  }, [botId, sessionId, inputId]);
  if (!text && !typing) return null;
  const bubble = (
    <div data-selection-quote-scope=""
      className={cn('flex w-full flex-col items-start gap-1.5', 'group/message', 'chat-bubble-layout')}
    >
      <ChatBubble
        role="status"
        aria-atomic="true"
        data-plugin-appearance-region
        data-plugin-appearance-speaker="assistant"
        data-bot-reply-bubble=""
        data-agent-bot-reply-preview={text ? '' : undefined}
        data-chat-copy-exclude
        {...{ [SHARE_EXCLUDE_ATTR]: '' }}
        className={cn(CHAT_BUBBLE_COLUMN_CLASS, 'w-fit')}
      >
        {text
          ? <div className="whitespace-pre-wrap break-words">{text}</div>
          : <span className="select-none text-13 text-[var(--text-secondary)]">{t('bots.list.typing')}</span>}
      </ChatBubble>
    </div>
  );
  const row = avatar
    ? <div className="flex items-start gap-2.5">
      <span className="mt-0.5 inline-flex shrink-0">{avatar}</span>
      <div className="min-w-0 flex-1">{bubble}</div>
    </div>
    : bubble;
  return <div className="mt-3">{row}</div>;
}

const activityFooterRevealClass = 'pointer-events-none opacity-0 transition-opacity duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] focus-within:pointer-events-auto focus-within:opacity-100 group-hover/message:pointer-events-auto group-hover/message:opacity-100 motion-reduce:transition-none [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100';

function ActivityFooter({ children, align, wrap, revealOnHover }: {
  children: ReactNode;
  align: 'start' | 'end';
  wrap?: boolean;
  revealOnHover?: boolean;
}) {
  return <div
    data-agent-bot-activity-footer=""
    data-chat-copy-exclude
    {...{ [SHARE_EXCLUDE_ATTR]: '' }}
    className={cn('flex min-w-0 select-none items-center gap-1 text-12 text-[var(--text-secondary)]',
      wrap ? 'min-h-7 flex-wrap' : 'h-7', align === 'end' ? 'justify-end' : 'justify-start',
      revealOnHover && activityFooterRevealClass)}
  >{children}</div>;
}

const activityButtonClass = 'inline-flex h-full min-w-0 max-w-full items-center gap-1 rounded-md px-1 text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] aria-expanded:bg-[var(--surface-hover)] aria-expanded:text-foreground';

function ActivityLabel({ action, title }: { action: string; title?: string }) {
  return <>
    <Target size={13} className="shrink-0" aria-hidden />
    <span className="min-w-0 truncate">{title ? action + ' · ' + title : action}</span>
  </>;
}

export function AgentBotActivityReplyLink({ botId, sessionId, rootId, speakerLabel }: {
  botId: string; sessionId: string; rootId: string; speakerLabel?: string;
}) {
  const { t } = useTranslation();
  const action = t('bots.duplex.viewActivity');
  return <ActivityFooter align="start" revealOnHover>
    <button type="button" className={activityButtonClass}
      title={speakerLabel ? action + ' · ' + speakerLabel : action} onClick={() => {
        void openActivity({ botId, sessionId }, rootId).catch(() => toast.error(t('bots.dmThread.openFailed')));
      }}>
      <ActivityLabel action={action} title={speakerLabel} />
    </button>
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
      : meta.state === 'accepted' || !primary || !botId || !sessionId ? 'bots.duplex.received'
      : primary.archived && !multi ? 'bots.activity.archived'
      : undefined
  );
  const rawFailureReason = failed || interrupted ? (abnormal?.target.failureReason ?? meta.failureReason) : undefined;
  const failureReason = rawFailureReason
    ? localizeSubscriptionAccountError(rawFailureReason, t, language) ?? rawFailureReason
    : undefined;
  const canOpen = Boolean(botId && sessionId && primary);
  const StatusIcon = failed || interrupted ? AlertCircle : status === 'bots.duplex.received' ? Check : null;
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
        <button type="button" className={activityButtonClass}
          aria-haspopup={multi ? 'dialog' : undefined}
          aria-expanded={multi ? expanded : undefined}
          title={buttonTitle}
          onClick={event => {
            if (multi) return;
            event.preventDefault();
            open(primary);
          }}>
          <ActivityLabel action={action} title={title} />
          {multi && <ChevronDown size={12} aria-hidden className="shrink-0" />}
        </button>
      </PopoverTrigger>
      {multi && <PopoverContent align="end" aria-label={action}
        className="max-h-[var(--radix-popover-content-available-height)] max-w-[var(--radix-popover-content-available-width)] overflow-y-auto p-1.5">
        {entries.map((entry, index) => (
          <button key={entry.target.rootId} type="button"
            className="flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--surface-hover)] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
            onClick={() => { setExpanded(false); open(entry); }}>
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
    {status && <span role="status" data-agent-bot-input-status={abnormal?.target.state ?? meta.state}
      data-agent-bot-received={status === 'bots.duplex.received' ? '' : undefined}
      title={failureReason ? t(status) + ' · ' + failureReason : t(status)}
      className={cn('flex min-w-0 items-center gap-1 whitespace-nowrap', canOpen && 'max-w-[40%]')}>
      {StatusIcon && <StatusIcon size={13} aria-hidden className={cn('shrink-0', failed && 'text-[var(--error-fg)]')} />}
      <span className="truncate">{t(status)}</span>
    </span>}
    {failureReason && <span data-agent-bot-failure-reason title={failureReason}
      className="min-w-0 max-w-[55%] truncate text-11 text-[var(--error-fg)]">{failureReason}</span>}
  </ActivityFooter>;
}
