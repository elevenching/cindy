import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive } from 'lucide-react';
import type { Session } from '@/lib/ccAgent.types';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useSessionLifecycleActions } from './hooks/useSessionLifecycleActions';

export function archivedHistoryActive(
  session: Pick<Session, 'status'> | null | undefined,
  options: { readOnly?: boolean; companionLane?: boolean; archivedInPlace?: boolean } = {},
): boolean {
  if (!session || session.status !== 'archived') return false;
  if (!options.archivedInPlace) return false;
  if (options.readOnly || options.companionLane) return false;
  return true;
}

export function useArchivedInPlaceHistory(
  session: Pick<Session, 'id' | 'status'> | null | undefined,
): boolean {
  const [witnessedActive, setWitnessedActive] = useState(() => session?.status === 'active');
  const seenId = useRef(session?.id);
  useEffect(() => {
    if (seenId.current !== session?.id) {
      seenId.current = session?.id;
      setWitnessedActive(session?.status === 'active');
      return;
    }
    if (session?.status === 'active') setWitnessedActive(true);
  }, [session?.id, session?.status]);
  return session?.status === 'archived' && witnessedActive;
}

export function ArchivedHistoryBanner({
  session,
  restorable = true,
  className,
  style,
}: {
  session: Session;
  restorable?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const { t } = useTranslation();
  const { unarchiveSession } = useSessionLifecycleActions();
  const [busy, setBusy] = useState(false);
  const restore = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await unarchiveSession(session.id);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      role="status"
      data-archived-history-banner=""
      className={cn(
        'mx-auto flex items-start gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3',
        className,
      )}
      style={style}
    >
      <span aria-hidden className="mt-0.5 inline-flex shrink-0 text-[var(--text-secondary)]">
        <Archive size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="break-words text-13 leading-[1.54] text-[var(--text-primary)]">
          {t('ccAgent.archivedHistory.title')}
        </div>
        <div className="mt-1 text-12 leading-[1.667] text-[var(--text-secondary)]">
          {t('ccAgent.archivedHistory.description')}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {restorable && (
            <Button size="sm" compact disabled={busy} onClick={() => void restore()}>
              {t('ccAgent.archivedHistory.restore')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
