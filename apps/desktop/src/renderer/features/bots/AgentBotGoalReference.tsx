import { CornerUpRight, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { cn } from '@/lib/utils';

function shortGoalReferenceId(goalId: string): string {
  const compact = goalId.replace(/[^a-zA-Z0-9_-]/g, '');
  return compact.length <= 12 ? compact || goalId : compact.slice(0, 8);
}

export function requestAgentBotGoalReferenceLocate(sessionId: string | undefined, goalId: string): void {
  if (!sessionId) return;
  requestChatTaskFocus(sessionId, goalId, 'goal-reference');
}

export function AgentBotGoalReference({ goalId, messageId, title, excerpt, onLocate, onClear, className }: {
  goalId: string;
  messageId?: string;
  title?: string;
  excerpt?: string;
  onLocate?: () => void;
  onClear?: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const locatorId = messageId ?? goalId;
  const fallback = t('bots.duplex.referenceMessageFallback', { id: shortGoalReferenceId(locatorId) });
  const name = title?.trim() || excerpt?.trim() || fallback;
  const label = t('bots.duplex.supplementTo', { title: name });
  return <div
    data-agent-bot-goal-reference={goalId}
    data-agent-bot-goal-message={locatorId}
    className={cn('flex min-h-7 min-w-0 max-w-full items-center gap-1 text-12 text-[var(--text-secondary)]', className)}
  >
    <button
      type="button"
      title={label}
      onClick={onLocate}
      className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md px-1.5 text-left text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
    >
      <CornerUpRight size={13} aria-hidden className="shrink-0" />
      <span className="min-w-0 truncate">{label}</span>
    </button>
    {onClear ? <button
      type="button"
      aria-label={t('bots.duplex.cancelSupplement')}
      onClick={onClear}
      className="grid size-7 shrink-0 place-items-center rounded-lg hover:bg-[var(--surface-hover)]"
    >
      <X size={14} aria-hidden />
    </button> : null}
  </div>;
}
