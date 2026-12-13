import type { ComponentProps } from 'react';
import { ListTree } from 'lucide-react';
import { cn } from '@/lib/utils';

export function AgentBotActivityExecutionsButton({ count, title, ...buttonProps }: {
  count: number;
  title: string;
} & ComponentProps<'button'>) {
  return <button {...buttonProps} type="button" title={title}
    className={cn('inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-1.5 text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] data-[state=open]:bg-[var(--surface-hover)] data-[state=open]:text-[var(--text-primary)]', buttonProps.className)}>
    <ListTree size={14} aria-hidden />
    <span className="whitespace-nowrap">{title}</span>
    <span className="tabular-nums text-[var(--text-tertiary)]">{count}</span>
  </button>;
}
