import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { RenderItem } from './messageWorkGroups';

export interface UseStickyTurnHeaderVisibilityParams {
  enabled: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  activeUserClientId: string | null;
  activeUserRenderKey: string | null;
  visibleStartIdx: number;
  allRenderItems: readonly RenderItem[];
  visibleItemCount: number;
}

function escapeSelectorValue(value: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&');
}

/**
 * Tracks whether the active running turn's inline user instruction has scrolled
 * above the top edge of the scroll viewport so MessageStream can pin the overlay
 * StickyTurnHeader outside the virtualized items container.
 */
export function useStickyTurnHeaderVisibility({
  enabled,
  scrollRef,
  activeUserClientId,
  activeUserRenderKey,
  visibleStartIdx,
  allRenderItems,
  visibleItemCount,
}: UseStickyTurnHeaderVisibilityParams): boolean {
  const [visible, setVisible] = useState(false);

  const evaluate = useCallback(() => {
    const container = scrollRef.current;
    if (!enabled || !activeUserClientId || !container) {
      setVisible(false);
      return;
    }

    const activeIdx = activeUserRenderKey
      ? allRenderItems.findIndex((item) => item.key === activeUserRenderKey)
      : -1;

    if (container.scrollTop <= 0 && (activeIdx < 0 || activeIdx >= visibleStartIdx)) {
      setVisible(false);
      return;
    }

    const target =
      container.querySelector(`[data-user-msg-id="${escapeSelectorValue(activeUserClientId)}"]`) ??
      (activeUserRenderKey
        ? container.querySelector(
            `[data-render-item-key="${escapeSelectorValue(activeUserRenderKey)}"]`,
          )
        : null);

    if (target instanceof HTMLElement) {
      const nextVisible =
        target.getBoundingClientRect().top < container.getBoundingClientRect().top - 4;
      setVisible(nextVisible);
      return;
    }

    // If the active user prompt is scrolled out of the leading render window, keep it pinned above.
    setVisible(activeIdx >= 0 && activeIdx < visibleStartIdx);
  }, [activeUserClientId, activeUserRenderKey, allRenderItems, enabled, scrollRef, visibleStartIdx]);

  useLayoutEffect(() => {
    evaluate();
  }, [evaluate, visibleItemCount]);

  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const container = scrollRef.current;
    if (!enabled || !container) {
      setVisible(false);
      return;
    }

    const scheduleEvaluate = () => {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        evaluate();
      });
    };

    container.addEventListener('scroll', scheduleEvaluate, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(scheduleEvaluate);
      observer.observe(container);
    }

    return () => {
      container.removeEventListener('scroll', scheduleEvaluate);
      observer?.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [enabled, evaluate, scrollRef]);

  return visible;
}
