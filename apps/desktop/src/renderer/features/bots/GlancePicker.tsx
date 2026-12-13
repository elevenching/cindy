import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight, LayoutGrid } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchInput } from '@/components/ui/search-input';
import { cn } from '@/lib/utils';
import type { BuddyActivityPhase } from '../../../shared/buddyActivity';

export function GlancePopover({ label, triggerTitle, badge, testId, onVisibleChange, children }: {
  label: string;
  triggerTitle?: string;
  badge?: ReactNode;
  testId?: string;
  onVisibleChange?(visible: boolean): void;
  children(close: () => void, pin: () => void): ReactNode;
}) {
  const [mode, setMode] = useState<'closed' | 'preview' | 'pinned'>('closed');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const returnFocus = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancel = () => clearTimeout(timer.current);
  useEffect(() => cancel, []);
  const close = () => {
    cancel();
    setMode('closed');
    onVisibleChange?.(false);
  };
  const pin = () => {
    cancel();
    setMode('pinned');
    onVisibleChange?.(true);
  };
  const preview = () => {
    setMode('preview');
    onVisibleChange?.(true);
  };
  const leave = () => {
    cancel();
    timer.current = setTimeout(() => {
      if (modeRef.current !== 'preview') return;
      setMode('closed');
      onVisibleChange?.(false);
    }, 160);
  };
  return <Popover open={mode !== 'closed'} onOpenChange={open => open ? pin() : close()}>
    <PopoverTrigger asChild>
      <button type="button" aria-label={triggerTitle ? `${triggerTitle} · ${label}` : label} title={triggerTitle} data-testid={testId && testId + '-button'}
        style={WINDOW_NO_DRAG_STYLE}
        aria-pressed={mode === 'pinned'}
        onPointerEnter={event => {
          cancel();
          if (event.pointerType === 'mouse' && mode === 'closed') {
            timer.current = setTimeout(preview, 250);
          }
        }}
        onPointerLeave={leave}
        onClick={event => {
          if (mode !== 'preview') return;
          event.preventDefault();
          pin();
        }}
        className={cn('cindy-button-frame relative hover:[--button-face-bg:var(--surface-hover)] active:[--button-face-bg:var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          triggerTitle
            ? 'inline-flex min-h-7 min-w-0 max-w-full items-center gap-1 rounded-md px-1 text-left font-medium text-[var(--text-primary)]'
            : 'grid size-7 shrink-0 place-items-center rounded-full',
          mode !== 'closed' && '[--button-face-bg:var(--surface-hover)] text-[var(--text-primary)]')}>
        {triggerTitle ? <>
          <span className="min-w-0 truncate [@container(max-width:480px)]:line-clamp-2 [@container(max-width:480px)]:whitespace-normal [@container(max-width:480px)]:break-all">{triggerTitle}</span>
          <ChevronDown size={13} className="shrink-0" aria-hidden />
        </> : <LayoutGrid size={15} aria-hidden />}
        {badge}
      </button>
    </PopoverTrigger>
    <PopoverContent align="end" sideOffset={6} collisionPadding={12} aria-label={label}
      data-testid={testId && testId + '-popover'}
      onPointerEnter={cancel} onPointerLeave={leave} onPointerDownCapture={pin}
      onOpenAutoFocus={event => { if (mode === 'preview') event.preventDefault(); }}
      onEscapeKeyDown={() => { returnFocus.current = mode === 'pinned'; }}
      onCloseAutoFocus={event => {
        if (!returnFocus.current) event.preventDefault();
        returnFocus.current = false;
      }}
      className="flex w-[360px] max-w-[calc(100vw-24px)] flex-col has-[[data-glance-management]]:w-[540px] overflow-y-auto p-0"
      style={{ maxHeight: 'var(--radix-popover-content-available-height, calc(100dvh - 24px))', ...WINDOW_NO_DRAG_STYLE }}>
      {children(close, pin)}
    </PopoverContent>
  </Popover>;
}

export interface GlanceChoice {
  id: string;
  label: string;
  phase: BuddyActivityPhase | 'inbox' | 'snoozed' | 'archived';
  detail?: string;
  disabled?: boolean;
  selected?: boolean;
  extra?: ReactNode;
  execution?: boolean;
  onSelect(): void;
}

const phases = ['inbox', 'waiting', 'working', 'verifying', 'reviewing', 'queued', 'retrying', 'failed', 'completed', 'snoozed', 'archived'] as const;

export function GlanceChoices({ choices, heading, empty, onAll, more }: {
  choices: GlanceChoice[];
  heading: string;
  empty: ReactNode;
  onAll?(): void;
  more?: ReactNode;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const query = search.trim().toLocaleLowerCase();
  const matching = choices.filter(item => [item.label, item.detail].some(value => value?.toLocaleLowerCase().includes(query)));
  return <>
    <div className="shrink-0 space-y-2 px-3 pb-2 pt-3">
      <h3 className="truncate text-13 font-medium" title={heading}>{heading}</h3>
      <SearchInput value={search} onChange={setSearch} aria-label={t('bots.activity.search')} placeholder={t('bots.activity.search')} />
    </div>
    <div className="min-h-0 max-h-80 overflow-y-auto overscroll-contain px-1.5 pb-1.5">
      {phases.map(phase => {
        const rows = matching.filter(row => row.phase === phase);
        return rows.length > 0 && <section key={phase}>
          <h4 className="px-2 py-1.5 text-11 font-medium text-[var(--text-secondary)]">
            {phase === 'inbox' || phase === 'snoozed' || phase === 'archived'
              ? t(`ccAgent.sidebar.inbox.${phase}`) : t(`bots.activity.phase.${phase}`)}
          </h4>
          {rows.map(item => <div key={item.id} className="flex items-center gap-1"
            data-execution-session={item.execution ? item.id : undefined} data-execution-phase={item.execution ? item.phase : undefined}>
            <button type="button" aria-current={item.selected || undefined} disabled={item.disabled} onClick={item.onSelect}
              className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)] aria-current:bg-[var(--surface-chip)]">
              <span className="min-w-0 flex-1">
                <span title={item.label} className="block truncate text-13">{item.label}</span>
                {item.detail && <span className="block truncate text-11 text-[var(--text-secondary)]" title={item.detail}>{item.detail}</span>}
              </span>
              {item.selected && <Check size={14} aria-hidden />}
            </button>
            {item.extra}
          </div>)}
        </section>;
      })}
      {!matching.length && <div role="status" className="p-3 text-12 text-[var(--text-secondary)]">{choices.length ? t('bots.activity.noMatch') : empty}</div>}
      {more}
    </div>
    {onAll && <button type="button" className="flex min-h-9 shrink-0 items-center justify-between border-t border-[var(--border-default)] px-3 text-12 font-medium hover:bg-[var(--surface-hover)]"
      onClick={onAll}>{t('bots.activity.viewAll')}<ChevronRight size={14} aria-hidden /></button>}
  </>;
}
