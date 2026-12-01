import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

type StickyTurnPhase = 'inline' | 'traveling' | 'docked';

interface StickyTurnHeaderVisibilityParams {
  userClientId: string | null;
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  inlinePromptRef: RefObject<HTMLDivElement | null>;
  inlineStatusRef: RefObject<HTMLDivElement | null>;
  headerRef: RefObject<HTMLDivElement | null>;
  stickyStatusRef: RefObject<HTMLDivElement | null>;
  occlusionRef: RefObject<number>;
  statusBeforeWindow: boolean;
}

/**
 * Keep the first lines of a long prompt readable as it reaches the top.
 * Its preview contracts in place while the status row follows the inline
 * status to its docked position. Keyed rows retain their original heights.
 */
export function useStickyTurnHeaderVisibility({
  userClientId,
  scrollRef,
  contentRef,
  inlinePromptRef,
  inlineStatusRef,
  headerRef,
  stickyStatusRef,
  occlusionRef,
  statusBeforeWindow,
}: StickyTurnHeaderVisibilityParams): StickyTurnPhase {
  const [presented, setPresented] = useState<{
    userClientId: string;
    phase: Exclude<StickyTurnPhase, 'inline'>;
  } | null>(null);
  const travel = useRef({ header: null as HTMLDivElement | null, textExtra: 0, gapExtra: 0, lines: 2 });

  const evaluate = useCallback(() => {
    const viewport = scrollRef.current;
    const header = headerRef.current;
    const stickyStatus = stickyStatusRef.current;
    const inlineStatus = inlineStatusRef.current?.getBoundingClientRect();
    let phase: StickyTurnPhase = 'inline';
    let occlusion = 0;

    if (userClientId && viewport && header && stickyStatus) {
      const canTravel = header.hasAttribute('data-sticky-turn-has-text');
      const previous = travel.current;
      const currentTextExtra = canTravel && previous.header === header ? previous.textExtra : 0;
      const currentGapExtra = canTravel && previous.header === header ? previous.gapExtra : 0;
      const stickyStatusRect = stickyStatus.getBoundingClientRect();
      const headerRect = header.getBoundingClientRect();
      const dockedHeight = headerRect.height - currentTextExtra - currentGapExtra;
      const remaining = inlineStatus
        ? inlineStatus.bottom - (stickyStatusRect.bottom - currentTextExtra - currentGapExtra)
        : 0;
      let textExtra = 0;
      let gapExtra = 0;
      let lines = 2;

      if (inlineStatus && viewport.scrollTop > 0) {
        if (remaining <= 0) {
          phase = 'docked';
        } else if (canTravel) {
          const inlineBubble = inlinePromptRef.current?.querySelector('[data-user-message-bubble]');
          const previewBubble = header.querySelector('[data-sticky-turn-prompt]');
          const previewText = header.querySelector('[data-sticky-turn-text]');
          if (inlineBubble && previewBubble && previewText) {
            const inlineBubbleRect = inlineBubble.getBoundingClientRect();
            const previewBubbleRect = previewBubble.getBoundingClientRect();
            const travelDistance = previewBubbleRect.top - inlineBubbleRect.top;
            // An inline prompt can be expanded to arbitrary length. Leave a
            // body area to scroll in while that prompt is still passing by.
            if (travelDistance >= 0 && dockedHeight + remaining <= viewport.clientHeight - 32) {
              phase = 'traveling';
              // The source reserves room for message actions, so preserve its
              // gap at the start and let it taper to the normal message gap.
              const dockedGap = stickyStatusRect.top - previewBubbleRect.bottom - currentGapExtra;
              const inlineGap = inlineStatus.top - inlineBubbleRect.bottom;
              gapExtra = Math.min(remaining, Math.max(0, inlineGap - dockedGap) *
                (remaining / (remaining + travelDistance)));
              textExtra = remaining - gapExtra;
              const lineHeight = parseFloat(getComputedStyle(previewText).lineHeight);
              if (lineHeight > 0) lines += Math.floor(textExtra / lineHeight);
            }
          }
        }
      } else if (!inlineStatus && statusBeforeWindow) {
        phase = 'docked';
      }

      if (previous.header !== header || previous.textExtra !== textExtra ||
          previous.gapExtra !== gapExtra || previous.lines !== lines) {
        header.style.setProperty('--sticky-turn-text-extra', `${textExtra}px`);
        header.style.setProperty('--sticky-turn-gap', `${gapExtra}px`);
        header.style.setProperty('--sticky-turn-lines', String(lines));
        travel.current = { header, textExtra, gapExtra, lines };
      }
      if (phase !== 'inline') {
        occlusion = dockedHeight + textExtra + gapExtra;
      }
    }

    if (occlusionRef.current !== occlusion) {
      occlusionRef.current = occlusion;
      viewport?.style.setProperty('--sticky-turn-occlusion', `${occlusion}px`);
    }
    setPresented((previous) => {
      if (!userClientId || phase === 'inline') return null;
      if (previous?.userClientId === userClientId && previous.phase === phase) return previous;
      return { userClientId, phase };
    });
  }, [
    headerRef, inlinePromptRef, inlineStatusRef, occlusionRef, scrollRef,
    statusBeforeWindow, stickyStatusRef, userClientId,
  ]);

  // A new render window can mount or remove the inline status row.
  useLayoutEffect(evaluate);

  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    const header = headerRef.current;
    if (!userClientId || !viewport || !header) return;

    let frame: number | null = null;
    const onScroll = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        evaluate();
      });
    };
    viewport.addEventListener('scroll', onScroll, { passive: true });
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(evaluate) : null;
    observer?.observe(viewport);
    observer?.observe(header);
    if (contentRef.current) observer?.observe(contentRef.current);
    return () => {
      viewport.removeEventListener('scroll', onScroll);
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [contentRef, evaluate, headerRef, scrollRef, userClientId]);

  return presented?.userClientId === userClientId ? presented.phase : 'inline';
}
