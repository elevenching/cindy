import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { TurnStatusRow } from './TurnStatusRow';
import type { TurnHeaderDescriptor } from './turnHeaderModel';
import { resolveUserDisplayText } from './userMessageDisplayText';

export interface StickyTurnHeaderProps {
  descriptor: TurnHeaderDescriptor;
  contentWidth?: CSSProperties['maxWidth'];
}

/**
 * Viewport-top overlay pinning the active running turn's user prompt and
 * live executor status row when the inline instruction scrolls out of view.
 * Sits as a sibling of the scroll container so MessageViewportGeometry rows
 * keep exact in-flow measurements.
 */
export function StickyTurnHeader({ descriptor, contentWidth }: StickyTurnHeaderProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [isTruncated, setIsTruncated] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);

  const displayText = useMemo(
    () => resolveUserDisplayText(descriptor.userMessage).trim(),
    [descriptor.userMessage],
  );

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
    setExpanded(false);
  }, [descriptor.userClientId]);

  useLayoutEffect(() => {
    const node = textRef.current;
    if (!node || !displayText) {
      setIsTruncated(false);
      return;
    }

    const measure = () => {
      // Only detect clipping while line-clamped; once expanded, keep toggle visible so users can collapse.
      if (expanded) return;
      setIsTruncated(node.scrollHeight > node.clientHeight + 1);
    };

    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [displayText, expanded]);

  return (
    <div
      data-sticky-turn-header=""
      role="region"
      aria-label={t('chat.turnHeader.stickyAriaLabel')}
      className="wallpaper-sticky-turn-header pointer-events-none absolute inset-x-0 top-0 z-raised border-b border-[var(--border-default)] bg-[hsl(var(--content-area))]"
    >
      <div
        className="mx-auto flex w-full flex-col gap-2 pt-2.5 pb-2"
        style={{ maxWidth: contentWidth ?? 880 }}
      >
        {displayText || attachmentSummary ? (
          <div className="flex w-full justify-end">
            <div className="pointer-events-auto max-w-[82%] rounded-xl border border-[var(--msg-user-border)] bg-[var(--msg-user-bg)] px-3.5 py-2 text-13 leading-relaxed text-foreground">
              {displayText ? (
                <div
                  ref={textRef}
                  data-sticky-turn-text=""
                  className={cn(
                    'whitespace-pre-wrap break-words',
                    expanded ? 'max-h-[35vh] overflow-y-auto' : 'line-clamp-2',
                  )}
                >
                  {displayText}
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
            </div>
          </div>
        ) : null}
        <div className="pointer-events-auto">
          <TurnStatusRow descriptor={descriptor} variant="sticky" />
        </div>
      </div>
    </div>
  );
}
