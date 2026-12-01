import { memo, type Ref } from 'react';
import { cn } from '@/lib/utils';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import { useTurnDisplayDurationMs } from './TurnClockContext';
import { formatTurnClockDuration, type TurnHeaderDescriptor } from './turnHeaderModel';

export interface TurnStatusRowProps {
  descriptor: TurnHeaderDescriptor;
  variant: 'inline' | 'sticky';
  renderItemKey?: string;
  className?: string;
  ref?: Ref<HTMLDivElement>;
  inert?: boolean;
}

function TurnElapsedValue({ descriptor }: { descriptor: TurnHeaderDescriptor }) {
  const durationMs = useTurnDisplayDurationMs(descriptor);
  const formatted = formatTurnClockDuration(durationMs);
  if (!formatted) return null;

  return (
    <time
      data-turn-elapsed=""
      className="shrink-0 tabular-nums text-muted-foreground"
      dateTime={durationMs !== null ? `PT${Math.floor(durationMs / 1000)}S` : undefined}
    >
      {formatted}
    </time>
  );
}

/** Quiet single-line execution metadata row rendered directly beneath each turn prompt or in the sticky header. */
export const TurnStatusRow = memo(function TurnStatusRow({
  descriptor,
  variant,
  renderItemKey,
  className,
  ref,
  inert,
}: TurnStatusRowProps) {
  const { executorLabel, modelLabel, isRunning, userClientId } = descriptor;
  const hasIdentity = Boolean(executorLabel || modelLabel);

  return (
    <div
      ref={ref}
      inert={inert}
      data-turn-status-row={userClientId}
      data-turn-status-variant={variant}
      {...(renderItemKey ? { 'data-render-item-key': renderItemKey } : {})}
      {...(variant === 'inline' ? { [SHARE_EXCLUDE_ATTR]: '' } : {})}
      className={cn(
        'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-12 leading-snug text-muted-foreground select-none',
        className,
      )}
    >
      {isRunning ? (
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-bar-accent)] session-status-breathing"
        />
      ) : null}
      {hasIdentity ? (
        <span className="min-w-0 truncate">
          {executorLabel ? (
            <span className="font-medium text-foreground/75">{executorLabel}</span>
          ) : null}
          {executorLabel && modelLabel ? (
            <span aria-hidden="true" className="mx-1.5 text-muted-foreground/60">
              ·
            </span>
          ) : null}
          {modelLabel ? <span>{modelLabel}</span> : null}
        </span>
      ) : null}
      <TurnElapsedValue descriptor={descriptor} />
    </div>
  );
});
