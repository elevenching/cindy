import { useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Collapse } from '@/components/ui/collapse';
import { cn } from '@/lib/utils';
import type { BuddyActivityContextEntry } from '../../../shared/buddyActivityContext';

export function ActivityContextDisclosure({ entries }: { entries?: readonly BuddyActivityContextEntry[] }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const contextId = useId();
  const items = entries?.filter(entry => entry.text.trim()) ?? [];
  if (!items.length) return null;
  return <div data-activity-context-disclosure="" className="mt-2 border-t border-[var(--msg-user-border)] pt-1.5">
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={expanded ? contextId : undefined}
      onClick={() => setExpanded(value => !value)}
      className="inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-sm py-0.5 text-12 text-[var(--text-secondary)] transition-colors hover:text-[var(--msg-user-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      <ChevronRight
        size={12}
        aria-hidden
        className={cn(
          'shrink-0 transition-transform duration-[var(--motion-fast,150ms)]',
          expanded && 'rotate-90',
        )}
      />
      <span>{t('bots.activity.attachedContextCount', { count: items.length })}</span>
    </button>
    <Collapse open={expanded} id={contextId}>
      <div className="flex max-h-[min(22rem,50vh)] flex-col gap-2 overflow-y-auto pr-1 pt-1.5 text-12 leading-[1.6]">
        {items.map((entry, index) => (
          <section key={index} data-activity-context-entry={entry.kind} className="min-w-0">
            <div className="mb-0.5 text-11 font-medium text-[var(--text-secondary)]">
              {entry.kind === 'guidance'
                ? t('bots.activity.attachedContextGuidance')
                : t(entry.role === 'user' ? 'bots.activity.attachedContextYou' : 'bots.activity.attachedContextCompanion')}
            </div>
            <div className="chat-content-text whitespace-pre-wrap break-words text-[var(--msg-user-text)]">
              {entry.text}
            </div>
          </section>
        ))}
      </div>
    </Collapse>
  </div>;
}
