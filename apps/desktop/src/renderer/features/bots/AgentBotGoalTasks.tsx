import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { AgentBotTaskEntry, AgentBotTaskGroup } from './agentBotGoalDetailsModel';

const TASK_GROUPS: readonly AgentBotTaskGroup[] = ['active', 'attention', 'done'];

const GROUP_LABEL_KEYS: Record<AgentBotTaskGroup, string> = {
  active: 'bots.activity.tasks.groups.active',
  attention: 'bots.activity.tasks.groups.attention',
  done: 'bots.activity.tasks.groups.done',
};

const GROUP_DOT_CLASSES: Record<AgentBotTaskGroup, string> = {
  active: 'bg-[var(--bot-unread-bg)]',
  attention: 'bg-[var(--warning-accent)]',
  done: 'bg-[var(--status-success)]',
};

export function AgentBotGoalTasks({
  tasks,
  renderSession,
  onConversation,
}: {
  tasks: readonly AgentBotTaskEntry[];
  renderSession(project: AgentBotTaskEntry['project']): ReactNode;
  onConversation?: () => void;
}) {
  const { t } = useTranslation();
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<AgentBotTaskGroup>>(() => new Set());
  const [doneExpanded, setDoneExpanded] = useState(false);
  const toggleGroup = (group: AgentBotTaskGroup) => {
    setCollapsedGroups(previous => {
      const next = new Set(previous);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  };
  return (
    <section
      role="region"
      aria-label={t('bots.activity.relatedTasks')}
      className="flex flex-col"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h2 className="text-14 font-semibold leading-[1.45] text-[var(--text-primary)]">{t('bots.activity.relatedTasks')}</h2>
        {onConversation && (
          <Button variant="secondary" size="xs" compact onClick={onConversation}>
            {t('bots.activity.tasks.viewConversation')}
          </Button>
        )}
      </div>
      {tasks.length === 0 ? (
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-6 text-center text-13 text-[var(--text-secondary-mid)]">
          {t('bots.activity.tasks.empty')}
        </div>
      ) : (
        TASK_GROUPS.map(group => {
          const items = tasks.filter(task => task.group === group);
          if (items.length === 0) return null;
          const collapsed = collapsedGroups.has(group);
          const previewItems = group === 'done' && !doneExpanded ? items.slice(0, 2) : items;
          return (
            <section key={group} className="mb-3.5 last:mb-0">
              <button
                type="button"
                aria-expanded={!collapsed}
                data-session-group={group}
                onClick={() => toggleGroup(group)}
                className="flex w-full items-center justify-between gap-2 border-b border-[var(--border-default)] px-0.5 py-2 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <span className="inline-flex items-center gap-1.5 text-12 font-semibold text-[var(--text-primary)]">
                  <span aria-hidden className={cn('size-1.5 rounded-full', GROUP_DOT_CLASSES[group])} />
                  {t(GROUP_LABEL_KEYS[group])}
                </span>
                <span className="inline-flex items-center gap-1 text-12 tabular-nums text-[var(--text-secondary-mid)]">
                  {t('bots.activity.countItems', { count: items.length })}
                  <ChevronDown size={14} className={cn('transition-transform', collapsed && '-rotate-90')} aria-hidden />
                </span>
              </button>
              {!collapsed && (
                <div className="flex flex-col gap-2 pt-2.5">
                  {previewItems.map(session => renderSession(session.project))}
                  {group === 'done' && items.length > 2 && (
                    <button
                      type="button"
                      onClick={() => setDoneExpanded(previous => !previous)}
                      className="self-start rounded-lg px-1.5 py-1 text-12 font-medium text-[var(--text-primary)] underline decoration-[var(--border-default)] underline-offset-2 transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      {doneExpanded
                        ? t('bots.activity.tasks.collapseDone')
                        : t('bots.activity.tasks.expandDone', { count: items.length - 2 })}
                    </button>
                  )}
                </div>
              )}
            </section>
          );
        })
      )}
    </section>
  );
}
