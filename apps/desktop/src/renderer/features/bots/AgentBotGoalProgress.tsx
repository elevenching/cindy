import { ChevronDown, MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { useSessionLinkTarget } from '@/components/chat/SessionLinkChip';
import { Button } from '@/components/ui/button';
import { buildSessionMessageDeepLink } from '@/lib/deepLink';
import { cn } from '@/lib/utils';
import {
  buildGoalProgressDays,
  isSameLocalDay,
  type AgentBotProgressDay,
  type AgentBotProgressEntry,
  type AgentBotProgressFilter,
  type AgentBotProgressKind,
} from './agentBotGoalDetailsModel';

export type OpenGoalMessage = (clientId: string, target: ReturnType<typeof useSessionLinkTarget>) => void;

const KIND_LABEL_KEYS: Record<AgentBotProgressKind, string> = {
  result: 'bots.activity.progress.kind.result',
  progress: 'bots.activity.progress.kind.progress',
  request: 'bots.activity.progress.kind.request',
  milestone: 'bots.activity.progress.kind.milestone',
};

const READING_CLASS = [
  'break-words text-14 leading-[1.78] text-[var(--text-primary-body-strong)]',
  '[&_p]:my-2.5 [&_p]:text-14 [&_p]:leading-[1.78] [&_p]:text-[var(--text-primary-body-strong)]',
  '[&_p:first-child]:mt-0 [&_p:last-child]:mb-0',
  '[&_h1]:my-3 [&_h1]:text-15 [&_h1]:font-semibold [&_h1]:leading-[1.45] [&_h1]:text-[var(--text-primary)]',
  '[&_h2]:my-3 [&_h2]:text-15 [&_h2]:font-semibold [&_h2]:leading-[1.45] [&_h2]:text-[var(--text-primary)]',
  '[&_h3]:my-3 [&_h3]:text-15 [&_h3]:font-semibold [&_h3]:leading-[1.45] [&_h3]:text-[var(--text-primary)]',
  '[&_h4]:my-3 [&_h4]:text-15 [&_h4]:font-semibold [&_h4]:leading-[1.45] [&_h4]:text-[var(--text-primary)]',
  '[&_h5]:my-3 [&_h5]:text-15 [&_h5]:font-semibold [&_h5]:leading-[1.45] [&_h5]:text-[var(--text-primary)]',
  '[&_h6]:my-3 [&_h6]:text-15 [&_h6]:font-semibold [&_h6]:leading-[1.45] [&_h6]:text-[var(--text-primary)]',
  '[&_h1:first-child]:mt-0 [&_h2:first-child]:mt-0 [&_h3:first-child]:mt-0 [&_h4:first-child]:mt-0 [&_h5:first-child]:mt-0 [&_h6:first-child]:mt-0',
  '[&_strong]:font-semibold [&_strong]:text-[var(--text-primary)]',
  '[&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5',
  '[&_li]:my-1 [&_li::marker]:text-[var(--text-secondary-mid)]',
  '[&_code]:text-13 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:w-full [&_table]:text-13 [&_blockquote]:my-2',
].join(' ');

const KIND_DOT_CLASSES: Record<AgentBotProgressKind, string> = {
  result: 'bg-[var(--status-success)]',
  progress: 'bg-[var(--bot-unread-bg)]',
  request: 'bg-[var(--warning-accent)]',
  milestone: 'bg-[var(--text-tertiary)]',
};

function MessageLink({ sessionId, clientId, onOpen }: {
  sessionId: string;
  clientId: string;
  onOpen: OpenGoalMessage;
}) {
  const { t } = useTranslation();
  const target = useSessionLinkTarget(buildSessionMessageDeepLink(sessionId, clientId, { deviceId: 'local' }));
  return (
    <button
      type="button"
      onClick={() => onOpen(clientId, target)}
      title={t('bots.activity.openSourceMessage')}
      aria-label={t('bots.activity.openSourceMessage')}
      className="ml-auto inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary-mid)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      <MessageSquare size={14} aria-hidden />
    </button>
  );
}

function ExpandButton({ expanded, onToggle }: { expanded: boolean; onToggle(): void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="mt-1 inline-flex h-7 items-center gap-1 rounded-lg px-1.5 text-12 font-semibold text-[var(--text-primary)] underline decoration-[var(--border-default)] underline-offset-2 transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      {t(expanded ? 'bots.activity.progress.collapse' : 'bots.activity.progress.expand')}
      <ChevronDown size={13} className={cn('transition-transform', expanded && 'rotate-180')} aria-hidden />
    </button>
  );
}

function ProgressEntryItem({ entry, isLast, sessionId, expanded, onToggleExpand, onOpenMessage, timeLabel }: {
  entry: AgentBotProgressEntry;
  isLast: boolean;
  sessionId: string;
  expanded: boolean;
  onToggleExpand(id: string): void;
  onOpenMessage: OpenGoalMessage;
  timeLabel: string;
}) {
  const { t } = useTranslation();
  const badge = (
    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-chip)] px-1.5 py-px text-11 font-semibold text-[var(--text-primary)]">
      <span aria-hidden className={cn('size-1.5 rounded-full', KIND_DOT_CLASSES[entry.kind])} />
      {t(KIND_LABEL_KEYS[entry.kind])}
    </span>
  );
  const toggle = () => onToggleExpand(entry.id);
  return (
    <li
      data-progress-entry={entry.id}
      data-progress-client-id={entry.clientId ?? ''}
      className="flex gap-2.5 pb-4 last:pb-1"
    >
      <div className="relative flex w-3 shrink-0 justify-center">
        {!isLast && <span aria-hidden className="absolute left-1/2 top-4 bottom-[-16px] w-px -translate-x-1/2 bg-[var(--border-default)]" />}
        <span
          aria-hidden
          className={cn(
            'relative mt-1 size-2 shrink-0 rounded-full',
            KIND_DOT_CLASSES[entry.kind],
            entry.kind === 'milestone' && 'mt-1.5 size-1.5',
          )}
        />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex min-h-7 flex-wrap items-center gap-1.5 text-12 tabular-nums text-[var(--text-secondary-mid)]">
          {timeLabel && <span>{timeLabel}</span>}
          {badge}
          {entry.clientId && <MessageLink sessionId={sessionId} clientId={entry.clientId} onOpen={onOpenMessage} />}
        </div>
        {entry.kind === 'milestone' ? (
          <p className="mt-0.5 break-words text-13 leading-[1.55] text-[var(--text-primary-body-strong)]">{entry.content}</p>
        ) : entry.kind === 'request' ? (
          <>
            {entry.long && !expanded ? (
              <p className="mt-1 line-clamp-2 break-words border-l-2 border-[var(--border-default)] pl-2.5 text-14 leading-[1.68] text-[var(--text-primary-body-strong)]">
                {entry.preview}
              </p>
            ) : (
              <div className="mt-1 whitespace-pre-wrap break-words border-l-2 border-[var(--border-default)] pl-2.5 text-14 leading-[1.68] text-[var(--text-primary-body-strong)]">
                {entry.content}
              </div>
            )}
            {entry.long && <ExpandButton expanded={expanded} onToggle={toggle} />}
          </>
        ) : (
          <>
            {entry.title && (
              <h4 className="mt-0.5 mb-1 break-words text-14 font-semibold leading-[1.48] text-[var(--text-primary)]">{entry.title}</h4>
            )}
            {entry.long && !expanded ? (
              <p className="line-clamp-2 break-words text-14 leading-[1.68] text-[var(--text-primary-body-strong)]">{entry.preview}</p>
            ) : entry.content ? (
              <div className={READING_CLASS} data-goal-reading="">
                <MarkdownRenderer workingDir="" content={entry.content} />
              </div>
            ) : (
              <p className="break-words text-14 leading-[1.68] text-[var(--text-primary-body-strong)]">{entry.preview}</p>
            )}
            {entry.long && <ExpandButton expanded={expanded} onToggle={toggle} />}
          </>
        )}
      </div>
    </li>
  );
}

export function AgentBotGoalProgress({
  entries,
  sessionId,
  filter,
  onFilterChange,
  expanded,
  onToggleExpand,
  collapsedDays,
  onToggleDay,
  loadingMore,
  hasMore,
  loadMore,
  onOpenMessage,
}: {
  entries: readonly AgentBotProgressEntry[];
  sessionId: string;
  filter: AgentBotProgressFilter;
  onFilterChange(filter: AgentBotProgressFilter): void;
  expanded: ReadonlySet<string>;
  onToggleExpand(id: string): void;
  collapsedDays: ReadonlySet<string>;
  onToggleDay(dayKey: string): void;
  loadingMore: boolean;
  hasMore: boolean;
  loadMore(): Promise<boolean>;
  onOpenMessage: OpenGoalMessage;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const now = Date.now();
  const visibleEntries = entries.filter(entry => filter === 'all' || entry.key);
  const days = buildGoalProgressDays(visibleEntries);
  const keyCount = entries.filter(entry => entry.key).length;
  const formatTime = (at: number) => {
    if (!Number.isFinite(at) || at <= 0) return '';
    return new Intl.DateTimeFormat(locale || undefined, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(at));
  };
  const formatDayLabel = (day: AgentBotProgressDay) => {
    if (day.dayKey === 'unknown') return t('bots.activity.progress.unknownDate');
    if (isSameLocalDay(day.at, now)) return t('bots.activity.progress.today');
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    if (isSameLocalDay(day.at, yesterday.getTime())) return t('bots.activity.progress.yesterday');
    return new Intl.DateTimeFormat(locale || undefined, { month: 'long', day: 'numeric' })
      .format(new Date(day.at));
  };
  const filterClass = (active: boolean) => cn(
    'inline-flex h-7 items-center gap-1 rounded-full border px-2 text-12 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
    active
      ? 'border-transparent bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]'
      : 'border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary-mid)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
  );
  return (
    <section
      role="tabpanel"
      id="agent-bot-goal-panel-progress"
      aria-labelledby="agent-bot-goal-tab-progress"
      className="flex flex-col"
    >
      <div className="mb-2.5 flex items-start justify-between gap-2">
        <div>
          <h2 className="text-14 font-semibold leading-[1.45] text-[var(--text-primary)]">{t('bots.activity.tabs.progress')}</h2>
          <p className="mt-0.5 text-12 tabular-nums leading-[1.45] text-[var(--text-secondary-mid)]">
            {t('bots.activity.progress.count', { count: visibleEntries.length })}
          </p>
        </div>
      </div>
      <div className="mb-2.5 flex flex-wrap items-center gap-1.5" role="group" aria-label={t('bots.activity.tabs.progress')}>
        <button type="button" data-progress-filter="all" className={filterClass(filter === 'all')} aria-pressed={filter === 'all'} onClick={() => onFilterChange('all')}>
          {t('bots.activity.progress.all')}
          <span className="tabular-nums">{entries.length}</span>
        </button>
        <button type="button" data-progress-filter="key" className={filterClass(filter === 'key')} aria-pressed={filter === 'key'} onClick={() => onFilterChange('key')}>
          {t('bots.activity.progress.key')}
          <span className="tabular-nums">{keyCount}</span>
        </button>
      </div>
      {days.length === 0 ? (
        <div className="py-8 text-center text-13 text-[var(--text-secondary-mid)]">{t('bots.activity.progress.empty')}</div>
      ) : (
        <div>
          {days.map(day => {
            const collapsed = collapsedDays.has(day.dayKey);
            return (
              <section key={day.dayKey} className="mb-2.5">
                <button
                  type="button"
                  aria-expanded={!collapsed}
                  onClick={() => onToggleDay(day.dayKey)}
                  className="flex w-full items-center justify-between gap-2 border-b border-[var(--border-default)] px-0.5 py-2 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <span className="text-12 font-semibold text-[var(--text-primary)]">{formatDayLabel(day)}</span>
                  <span className="inline-flex items-center gap-1 text-12 tabular-nums text-[var(--text-secondary-mid)]">
                    {t('bots.activity.progress.dayCount', { count: day.entries.length })}
                    <ChevronDown size={14} className={cn('transition-transform', collapsed && '-rotate-90')} aria-hidden />
                  </span>
                </button>
                {!collapsed && (
                  <ol className="pt-2.5">
                    {day.entries.map((entry, index) => (
                      <ProgressEntryItem
                        key={entry.id}
                        entry={entry}
                        isLast={index === day.entries.length - 1}
                        sessionId={sessionId}
                        expanded={expanded.has(entry.id)}
                        onToggleExpand={onToggleExpand}
                        onOpenMessage={onOpenMessage}
                        timeLabel={formatTime(entry.at)}
                      />
                    ))}
                  </ol>
                )}
              </section>
            );
          })}
        </div>
      )}
      {hasMore ? (
        <div className="flex justify-center pt-2">
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={loadingMore}
            loading={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? t('bots.activity.progress.loading') : t('bots.activity.progress.loadEarlier')}
          </Button>
        </div>
      ) : days.length > 0 ? (
        <p className="pt-2 text-center text-12 text-[var(--text-secondary-mid)]">
          {t('bots.activity.progress.allLoaded', { count: visibleEntries.length })}
        </p>
      ) : null}
    </section>
  );
}
