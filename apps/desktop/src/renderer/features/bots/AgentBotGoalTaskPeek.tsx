import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, MessageSquare, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { goalBadgeClassName, sortGoalTasks, taskPhaseTone } from './agentBotGoalPresentation';

export interface GoalTaskPeekState {
  item: AgentBotActivityItem;
  anchor: HTMLButtonElement;
  pinned: boolean;
}

export function useGoalTaskPeekController(containerRef?: RefObject<HTMLElement | null>) {
  const [peek, setPeek] = useState<GoalTaskPeekState | null>(null);
  const peekRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRef = useRef<GoalTaskPeekState | null>(null);
  activeRef.current = peek;

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const close = (returnFocus = false) => {
    clearTimer();
    const anchor = activeRef.current?.anchor;
    setPeek(null);
    if (returnFocus) anchor?.focus({ preventScroll: true });
  };

  const scheduleClose = () => {
    if (activeRef.current?.pinned) return;
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (!activeRef.current?.pinned) setPeek(null);
    }, 280);
  };

  const open = (item: AgentBotActivityItem, anchor: HTMLButtonElement, pinned = false) => {
    clearTimer();
    setPeek(current => {
      if (current?.anchor === anchor && current.item.rootId === item.rootId) {
        if (pinned) return { ...current, item, pinned: true };
        return current;
      }
      if (current?.pinned && !pinned) return current;
      return { item, anchor, pinned };
    });
  };

  const togglePin = (item: AgentBotActivityItem, anchor: HTMLButtonElement) => {
    clearTimer();
    const current = activeRef.current;
    if (current?.pinned && current.anchor === anchor) {
      setPeek(null);
      return;
    }
    setPeek({ item, anchor, pinned: true });
  };

  useEffect(() => {
    if (!peek) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (peekRef.current?.contains(target) || activeRef.current?.anchor.contains(target)) return;
      close(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (peekRef.current?.contains(target) || activeRef.current?.anchor.contains(target)) return;
      close(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && peekRef.current?.contains(target)) return;
      close(false);
    };
    const onResize = () => close(false);
    const scroller = containerRef?.current;
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('blur', onResize);
    scroller?.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('blur', onResize);
      scroller?.removeEventListener('scroll', onScroll, true);
    };
  }, [containerRef, peek]);

  useEffect(() => () => clearTimer(), []);

  return {
    peek,
    peekRef,
    clearTimer,
    open,
    togglePin,
    scheduleClose,
    close,
  };
}

export function AgentBotGoalTaskPeek({
  peek,
  peekRef,
  onPointerEnter,
  onPointerLeave,
  onFocusCapture,
  onClose,
  onOpenTask,
}: {
  peek: GoalTaskPeekState | null;
  peekRef: RefObject<HTMLDivElement | null>;
  onPointerEnter(): void;
  onPointerLeave(): void;
  onFocusCapture(): void;
  onClose(returnFocus?: boolean): void;
  onOpenTask(taskSessionId: string, item: AgentBotActivityItem): void;
}) {
  const { t } = useTranslation();
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!peek) {
      setCoords(null);
      return;
    }
    const node = peekRef.current;
    const anchorRect = peek.anchor.getBoundingClientRect();
    const width = node?.offsetWidth || 308;
    const height = node?.offsetHeight || 180;
    const placeLeft = anchorRect.left > width + 12;
    const rawLeft = placeLeft
      ? anchorRect.left - width - 6
      : anchorRect.left - width / 2 + anchorRect.width / 2;
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, rawLeft));
    const rawTop = placeLeft
      ? anchorRect.top + (anchorRect.height - height) / 2
      : anchorRect.bottom + height + 8 <= window.innerHeight
        ? anchorRect.bottom + 6
        : anchorRect.top - height - 6;
    const top = Math.max(8, Math.min(window.innerHeight - height - 8, rawTop));
    setCoords({ left, top });
  }, [peek, peekRef]);

  if (!peek) return null;
  const tasks = sortGoalTasks(peek.item.projects);
  const title = peek.item.title || t('bots.activity.title');
  const popover = (
    <div
      ref={peekRef}
      id={`agent-bot-goal-task-peek-${peek.item.rootId}`}
      role="region"
      aria-label={t('bots.activity.executionSessions')}
      data-testid="agent-bot-goal-task-peek"
      data-pinned={peek.pinned ? 'true' : 'false'}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onFocusCapture={onFocusCapture}
      style={coords ? { left: coords.left, top: coords.top } : { left: -9999, top: -9999 }}
      className="fixed z-dropdown max-h-[min(360px,70vh)] w-[min(320px,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1.5 shadow-[shadow:var(--shadow-menu)]"
    >
      <div className="flex items-center gap-2 px-2 py-1 text-12 text-[var(--text-secondary)]">
        <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]" title={title}>
          {title}
        </span>
        <button
          type="button"
          aria-label={t('bots.activity.closeTaskPreview')}
          onClick={() => onClose(true)}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <X size={13} aria-hidden />
        </button>
      </div>
      {tasks.length === 0 ? (
        <p className="px-2 py-3 text-center text-12 text-[var(--text-tertiary)]">
          {t('bots.activity.noExecutions')}
        </p>
      ) : (
        <div className="flex flex-col gap-0.5">
          {tasks.map(project => {
            const label = project.title || t('bots.activity.openSession');
            const phaseLabel = project.cancellation
              ? t(`bots.activity.cancellation.${project.cancellation}`)
              : project.waitingForWorkers
                ? t('bots.activity.waitingForWorkers')
                : t(`bots.activity.phase.${project.phase}`);
            return (
              <button
                key={project.id}
                type="button"
                data-testid="agent-bot-goal-task-peek-row"
                disabled={!project.sessionId}
                onClick={() => {
                  if (!project.sessionId) return;
                  onClose(false);
                  onOpenTask(project.sessionId, peek.item);
                }}
                className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-13 transition-colors enabled:hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <MessageSquare size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]" title={label}>
                  {label}
                </span>
                <span
                  className={cn(
                    'shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-11 font-medium',
                    goalBadgeClassName(taskPhaseTone(project.phase)),
                  )}
                >
                  {phaseLabel}
                </span>
                <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
  return createPortal(popover, document.body);
}
