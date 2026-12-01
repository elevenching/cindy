import { History, ChevronDown } from 'lucide-react';
import { lazy, Suspense, useEffect, useId, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import {
  getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { BuddyActivityView } from '../../../shared/buddyActivity';
import { buildDeepLink } from '../../../shared/deepLinkSchemes';

const SessionLinkChip = lazy(async () => ({ default: (await import('@/components/chat/SessionLinkChip')).SessionLinkChip }));

function ActivityRow({ item, expanded, toggle, openWorkbench }: {
  item: BuddyActivityView;
  expanded: boolean;
  toggle: () => void;
  openWorkbench: (url: string) => void;
}) {
  const { t } = useTranslation();
  const detailsId = useId();
  const expandable = Boolean(item.sessionId || item.workbenchUrl);

  const title = (
    <span className="flex min-w-0 items-center gap-2">
      <span className="min-w-0 flex-1 truncate font-medium" title={item.title}>{item.title}</span>
      <span className="shrink-0 text-12 text-[var(--text-secondary)]">{t(`bots.activity.phase.${item.phase}`)}</span>
      {expandable && <ChevronDown size={14} className={expanded ? 'shrink-0 rotate-180' : 'shrink-0'} aria-hidden />}
    </span>
  );
  const summary = item.progress
    ? <span className="block truncate text-12 text-[var(--text-secondary)]" title={item.progress}>{item.progress}</span>
    : null;

  return (
    <li className="min-w-0">
      {expandable ? (
        <button type="button" className="block min-h-8 w-full rounded-lg px-2 py-1.5 text-left text-13 hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
          aria-expanded={expanded} aria-controls={detailsId} onClick={toggle}>
          {title}
          {summary}
        </button>
      ) : <div className="min-h-8 px-2 py-1.5 text-13">{title}{summary}</div>}
      {expandable && (
        <div id={detailsId} hidden={!expanded}>
          {expanded && (
            <div className="flex flex-wrap items-center gap-2 px-2 pb-2 pt-1">
              {item.sessionId && (
                <Suspense fallback={null}>
                  <SessionLinkChip href={buildDeepLink('session/' + encodeURIComponent(item.sessionId) + '?device=local')} label={t('bots.activity.openSession')} />
                </Suspense>
              )}
              {item.workbenchUrl && (
                <Button size="sm" tone="quiet" compact onClick={() => openWorkbench(item.workbenchUrl!)}>
                  {t('bots.activity.openWorkbench')}
                </Button>
              )}
              {item.archivedWorkers?.map(worker => (
                <Suspense key={worker.sessionId} fallback={null}>
                  <SessionLinkChip href={buildDeepLink('session/' + encodeURIComponent(worker.sessionId) + '?device=local')} label={worker.title} />
                </Suspense>
              ))}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function useActivities(botId: string, sessionId: string) {
  const [rows, setRows] = useState<BuddyActivityView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const owner = getDataOwnerGeneration();
    let disposed = false;
    let pending = false;
    let dirty = false;
    const load = async (requested = false) => {
      if (disposed || (!requested && document.visibilityState === 'hidden')) return;
      if (pending) { dirty = true; return; }
      pending = true;
      try {
        const result = await window.electronAPI.maker.listBuddyActivities(sessionId);
        if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
        setFailed(!result.ok);
        if (result.ok) setRows(result.activities);
      } catch {
        if (!disposed && isDataOwnerGenerationCurrent(owner)) setFailed(true);
      } finally {
        pending = false;
        if (dirty && !disposed) {
          dirty = false;
          void load();
        }
      }
    };
    const unsubscribe = window.electronAPI.maker.onBuddyActivityChanged((event, ownerStamp) => {
      if (event.botId === botId && isDataOwnerPushCurrent(ownerStamp)) void load();
    });
    const onVisible = () => void load();
    document.addEventListener('visibilitychange', onVisible);
    void load(true);
    return () => {
      disposed = true;
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [botId, sessionId, reload]);
  return { rows, failed, retry: () => setReload(value => value + 1) };
}

function ActivityList({ rows, failed, retry, sessionId, close }: ReturnType<typeof useActivities> & { sessionId: string; close: () => void }) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string | null>(null);

  const openWorkbench = async (url: string) => {
    try {
      const { openUrlByPreference } = await import('@/components/chat/messageLinkActions');
      await openUrlByPreference(sessionId, url, t);
      close();
    } catch {
      const { toast } = await import('@/lib/toast');
      toast.error(t('bots.activity.openFailed'));
    }
  };

  return (
    <>
      {failed && (
        <div className="flex flex-wrap items-center justify-between gap-1 px-2 py-1.5 text-13" role="status">
          <span>{t('bots.activity.loadFailed')}</span>
          <Button size="sm" compact onClick={retry}>{t('bots.activity.retry')}</Button>
        </div>
      )}
      {!rows && !failed && <div className="flex justify-center p-3" role="status" aria-label={t('bots.activity.loading')}><Spinner size={16} /></div>}
      {rows?.length === 0 && !failed && <p className="px-2 py-2 text-13 text-[var(--text-secondary)]">{t('bots.activity.empty')}</p>}
      {rows && rows.length > 0 && (
        <ul aria-label={t('bots.activity.title')} className="space-y-1">
          {rows.map(item => <ActivityRow key={item.id} item={item} expanded={selected === item.id}
            toggle={() => setSelected(id => id === item.id ? null : item.id)}
            openWorkbench={url => void openWorkbench(url)} />)}
        </ul>
      )}
    </>
  );
}

function ScopedActivityButton({ botId, sessionId }: { botId: string; sessionId: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const activities = useActivities(botId, sessionId);
  const activeCount = activities.rows?.filter(item => item.phase !== 'completed').length ?? 0;
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next) activities.retry();
  };
  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" tone="quiet" compact style={WINDOW_NO_DRAG_STYLE}>
          <History size={15} aria-hidden />
          {t('bots.activity.title')}
          {activeCount > 0 && <span className="tabular-nums text-[var(--text-secondary)]">{activeCount}</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} aria-labelledby={titleId}
        className="max-h-[min(440px,var(--radix-popover-content-available-height))] w-[360px] max-w-[calc(100vw-16px)] overflow-y-auto p-2">
        <h2 id={titleId} className="px-2 pb-2 pt-1 text-14 font-medium">{t('bots.activity.title')}</h2>
        {open && <ActivityList {...activities} sessionId={sessionId} close={() => setOpen(false)} />}
      </PopoverContent>
    </Popover>
  );
}

export function BotActivityButton(props: { botId: string; sessionId: string }) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  return <ScopedActivityButton key={`${owner.generation}:${props.botId}:${props.sessionId}`} {...props} />;
}
