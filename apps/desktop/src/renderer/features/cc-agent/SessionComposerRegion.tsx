import type { CSSProperties, ReactNode, Ref } from 'react';
import { cn } from '@/lib/utils';

export function SessionComposerRegion({
  children,
  overlayInset,
  regionRef,
}: {
  children: ReactNode;
  overlayInset?: CSSProperties['left'];
  regionRef?: Ref<HTMLDivElement>;
}) {
  const overlay = overlayInset !== undefined;

  return (
    <div
      ref={regionRef}
      data-session-composer-region=""
      style={overlay ? { left: overlayInset, right: overlayInset } : undefined}
      className={cn(
        'flex flex-col items-center',
        overlay
          ? 'pointer-events-none absolute bottom-0'
          : 'relative shrink-0 border-t border-[var(--border-default)] bg-[var(--surface)] pt-2',
      )}
    >
      {overlay && (
        <div className="pointer-events-none h-8 w-full">
          <div className="wallpaper-composer-fade h-full w-full bg-gradient-to-t from-[hsl(var(--content-area))] to-transparent" />
        </div>
      )}
      <div className={cn(
        'pointer-events-auto flex w-full flex-col items-center pb-5',
        overlay && 'wallpaper-composer-zone bg-[hsl(var(--content-area))]',
      )}>
        {children}
      </div>
    </div>
  );
}
