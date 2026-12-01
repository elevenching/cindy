import { Spinner } from '@/components/ui/spinner';
import { useBotTranslation } from './botPronounContext';

/** Same line and spinner as the invitation welcome, shown inside the open chat while the first hello is composed. */
export function BotOpeningPending({ name }: { name: string }) {
  const { t } = useBotTranslation();
  return (
    <div
      className="pointer-events-none absolute inset-0 z-raised flex items-center justify-center px-6"
    >
      <p
        className="flex items-center gap-2 text-13 text-[var(--text-secondary)]"
        role="status"
        aria-live="polite"
      >
        <Spinner size={15} />
        {t('bots.invitation.welcome', { name })}
      </p>
    </div>
  );
}
