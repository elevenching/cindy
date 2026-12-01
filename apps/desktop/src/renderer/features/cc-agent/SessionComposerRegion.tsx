import type { ReactNode, Ref } from 'react';

export function SessionComposerRegion({
  children,
  regionRef,
}: {
  children: ReactNode;
  regionRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={regionRef}
      data-session-composer-region=""
      className="relative flex shrink-0 flex-col items-center pt-2"
    >
      <div className="flex w-full flex-col items-center pb-5">
        {children}
      </div>
    </div>
  );
}
