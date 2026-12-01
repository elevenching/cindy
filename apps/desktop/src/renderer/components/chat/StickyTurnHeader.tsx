import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { ChatBubble } from './ChatBubble';
import { TurnStatusRow } from './TurnStatusRow';
import type { TurnHeaderDescriptor } from './turnHeaderModel';
import { resolveUserDisplayText } from './userMessageDisplayText';

export interface StickyTurnHeaderProps {
  descriptor: TurnHeaderDescriptor;
  contentWidth?: CSSProperties['maxWidth'];
  phase: 'inline' | 'traveling' | 'docked';
  headerRef: RefObject<HTMLDivElement | null>;
  statusRef: RefObject<HTMLDivElement | null>;
}

/**
 * Measure the compact prompt before docking. When visible, this layer covers
 * the clipped part of the scroll viewport and shares the task background.
 */
export function StickyTurnHeader({
  descriptor, contentWidth, phase, headerRef, statusRef,
}: StickyTurnHeaderProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [isTruncated, setIsTruncated] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);
  const visible = phase !== 'inline';

  const displayText = useMemo(
    () => resolveUserDisplayText(descriptor.userMessage).trim(),
    [descriptor.userMessage],
  );
  const hasPromptText = Boolean(displayText);

  const attachmentSummary = useMemo(() => {
    const parts: string[] = [];
    const imageCount = descriptor.userMessage.images?.length ?? 0;
    if (imageCount > 0) {
      parts.push(t('chat.turnHeader.imageCount', { count: imageCount }));
    }
    const files = descriptor.userMessage.files ?? [];
    if (files.length > 0) {
      parts.push(`${t('chat.userMessage.attachmentPrefix')}${files.map((f) => f.name).join(', ')}`);
    }
    return parts.join(' · ');
  }, [descriptor.userMessage.files, descriptor.userMessage.images, t]);

  useEffect(() => {
    if (!visible) setExpanded(false);
  }, [visible]);

  useLayoutEffect(() => {
    const node = textRef.current;
    if (!node || !displayText) {
      setIsTruncated(false);
      return;
    }

    const measure = () => {
      // The travel phase reveals additional whole lines. Keep the toggle
      // stable and measure against the two-line docked size throughout.
      if (expanded) return;
      const lineHeight = parseFloat(getComputedStyle(node).lineHeight);
      setIsTruncated(node.scrollHeight > (lineHeight ? lineHeight * 2 : node.clientHeight) + 1);
    };

    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [displayText, expanded]);

  return (
    <div
      ref={headerRef}
      data-sticky-turn-layer=""
      data-sticky-turn-travel={phase === 'traveling' ? '' : undefined}
      data-sticky-turn-header={phase === 'docked' ? '' : undefined}
      data-sticky-turn-has-text={hasPromptText ? '' : undefined}
      inert={!visible}
      role="region"
      aria-label={t('chat.turnHeader.stickyAriaLabel')}
      className={cn(
        'pointer-events-none absolute inset-x-0 top-0 z-raised overflow-hidden [scrollbar-gutter:stable_both-edges]',
        !visible && 'invisible',
      )}
    >
      <div
        className="mx-auto flex w-full flex-col gap-3.5 pt-2.5 pb-3.5"
        style={{
          maxWidth: contentWidth ?? 880,
          rowGap: hasPromptText ? 'calc(0.875rem + var(--sticky-turn-gap, 0px))' : undefined,
        }}
      >
        {displayText || attachmentSummary ? (
          <div className="flex w-full justify-end">
            <ChatBubble
              speaker="user"
              data-sticky-turn-prompt=""
              className="pointer-events-auto max-w-[min(100%,488px)]"
            >
              {displayText ? (
                <div
                  className="chat-content-text"
                  style={isTruncated && !expanded
                    ? { minHeight: 'calc(2lh + var(--sticky-turn-text-extra, 0px))' }
                    : { paddingBottom: 'var(--sticky-turn-text-extra, 0px)' }}
                >
                  <div
                    ref={textRef}
                    data-sticky-turn-text=""
                    className={cn(
                      'whitespace-pre-wrap [overflow-wrap:anywhere]',
                      expanded ? 'max-h-[35vh] overflow-y-auto' : 'line-clamp-2',
                    )}
                    style={isTruncated && !expanded
                      ? { WebkitLineClamp: 'var(--sticky-turn-lines, 2)' }
                      : undefined}
                  >
                    {displayText}
                  </div>
                </div>
              ) : null}
              {attachmentSummary ? (
                <div
                  className={cn(
                    'truncate text-12 text-muted-foreground',
                    displayText && 'mt-1',
                  )}
                >
                  {attachmentSummary}
                </div>
              ) : null}
              {(isTruncated || expanded) && displayText ? (
                <div className="mt-1 flex justify-end">
                  <button
                    type="button"
                    data-sticky-turn-toggle=""
                    onClick={() => setExpanded((prev) => !prev)}
                    aria-expanded={expanded}
                    className="cursor-pointer rounded-sm text-12 font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    {expanded
                      ? t('chat.userMessage.collapseLongMessage')
                      : t('chat.userMessage.expandLongMessage')}
                  </button>
                </div>
              ) : null}
            </ChatBubble>
          </div>
        ) : null}
        <TurnStatusRow ref={statusRef} descriptor={descriptor} variant="sticky" />
      </div>
    </div>
  );
}
