import { useEffect, useRef, useState } from 'react';
import { HIDDEN_ANIMATION_ATTR, isWindowHidden } from '@/lib/hiddenAnimationGate';

function isCounterAnimationHidden(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false;
  return (
    isWindowHidden() ||
    document.documentElement.hasAttribute(HIDDEN_ANIMATION_ATTR) ||
    document.visibilityState === 'hidden'
  );
}

export function useAnimatedNumber(
  target: number,
  duration = 400,
  formatKey?: (value: number) => string | number,
): number {
  const [displayed, setDisplayed] = useState(target);

  const displayedRef = useRef(target);
  const rafRef = useRef<number | null>(null);

  displayedRef.current = displayed;

  useEffect(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    const from = displayedRef.current;
    const to = target;

    if (from === to) return;

    if (
      duration <= 0 ||
      to < from ||
      to - from < 2 ||
      isCounterAnimationHidden() ||
      (formatKey && formatKey(from) === formatKey(to))
    ) {
      displayedRef.current = to;
      setDisplayed(to);
      return;
    }

    const start = performance.now();

    const tick = (now: number) => {
      if (isCounterAnimationHidden()) {
        displayedRef.current = to;
        setDisplayed(to);
        rafRef.current = null;
        return;
      }

      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - (1 - t) * (1 - t);
      const value = t >= 1 ? to : Math.round(from + (to - from) * eased);
      const lastDisplayed = displayedRef.current;
      if (
        value !== lastDisplayed &&
        (t >= 1 || !formatKey || formatKey(value) !== formatKey(lastDisplayed))
      ) {
        displayedRef.current = value;
        setDisplayed(value);
      }

      if (t < 1) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = requestAnimationFrame(tick);

    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [target, duration, formatKey]);

  return displayed;
}
