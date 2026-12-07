import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Checkbox } from '@/components/ui/checkbox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import type { StartupWorkBatch, StartupWorkCandidate } from '../../../shared/startupWorkRecovery';
import { formatSidebarTime } from './lib/formatSidebarTime';

function groupCandidates(candidates: StartupWorkCandidate[]) {
  const groups = new Map<string, StartupWorkCandidate[]>();
  for (const candidate of candidates) {
    const key = candidate.group ? `group:${candidate.group.id}` : `task:${candidate.id}`;
    const tasks = groups.get(key) ?? [];
    tasks.push(candidate);
    groups.set(key, tasks);
  }
  return [...groups.entries()];
}

export function StartupWorkRecoveryDialog({
  suspended,
  onPendingChange,
}: {
  suspended: boolean;
  onPendingChange(pending: boolean): void;
}) {
  const { t } = useTranslation();
  const { dataOwnerId } = useAuth();
  const [loaded, setLoaded] = useState<{ owner: typeof dataOwnerId; batch: StartupWorkBatch }>();
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set());
  const [submitting, setSubmitting] = useState(false);
  const busy = useRef(false);
  const owner = useRef(dataOwnerId);
  owner.current = dataOwnerId;
  const batch = loaded?.owner === dataOwnerId ? loaded.batch : undefined;

  useEffect(() => {
    const read = window.electronAPI.localDb.sessions.startupWorkRecovery;
    if (!read) return;
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    onPendingChange(true);
    setSelection(new Set());
    const load = () => {
      void read().then(batch => {
        if (!active) return;
        setLoaded({ owner: dataOwnerId, batch });
        onPendingChange(batch.candidates.length > 0);
      }).catch(() => {
        if (active) retry = setTimeout(load, 2000);
      });
    };
    load();
    return () => { active = false; clearTimeout(retry); };
  }, [dataOwnerId, onPendingChange]);

  if (!batch?.candidates.length) return null;
  const { candidates } = batch;
  const selectedCount = candidates.filter(item => selection.has(item.id)).length;
  const allSelected = selectedCount === candidates.length;
  const toggle = (items: StartupWorkCandidate[], checked: boolean) => {
    setSelection(previous => {
      const next = new Set(previous);
      for (const item of items) {
        if (checked) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });
  };
  const submit = async (selected: string[]) => {
    const decide = window.electronAPI.localDb.sessions.decideStartupWorkRecovery;
    if (!decide || busy.current) return;
    busy.current = true;
    setSubmitting(true);
    try {
      const failed = new Set(await decide(batch.id, selected));
      if (owner.current !== dataOwnerId) return;
      const remaining = candidates.filter(item => failed.has(item.id));
      setLoaded({ owner: dataOwnerId, batch: { ...batch, candidates: remaining } });
      onPendingChange(remaining.length > 0);
      if (remaining.length) toast.error(t('chat.interruptedResumeDialog.decisionFailed'));
    } catch {
      if (owner.current === dataOwnerId) toast.error(t('chat.interruptedResumeDialog.decisionFailed'));
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
  };
  const row = (candidate: StartupWorkCandidate, title: string) => (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-2 hover:bg-[var(--surface-hover)]">
      <Checkbox
        checked={selection.has(candidate.id)}
        disabled={submitting}
        aria-label={title}
        onChange={event => toggle([candidate], event.target.checked)}
      />
      <span className="min-w-0 flex-1">
        <span className="block break-words text-13 text-[var(--confirm-title)]">{title}</span>
        <span className="mt-0.5 block break-words text-12 text-[var(--confirm-desc)]">
          {[
            candidate.project,
            candidate.progress,
            Date.now() - candidate.interruptedAt < 60_000
              ? t('chat.interruptedResumeDialog.interruptedJustNow')
              : t('chat.interruptedResumeDialog.interruptedAgo', {
                time: formatSidebarTime(new Date(candidate.interruptedAt).toISOString(), t),
              }),
          ].filter(Boolean).join(' · ')}
        </span>
      </span>
    </label>
  );
  const unnamed = t('ccAgent.common.unnamedSession');

  return (
    <ConfirmDialog
      open={!suspended}
      maxWidth={520}
      showCloseButton={false}
      loading={submitting}
      onOpenChange={open => { if (!open && !busy.current) void submit([]); }}
      title={t('chat.interruptedResumeDialog.title')}
      description={t('chat.interruptedResumeDialog.chooseStartupWork')}
      confirmText={t('chat.interruptedResumeDialog.resumeSelected')}
      cancelText={t('chat.interruptedResumeDialog.pauseAll')}
      confirmDisabled={selectedCount === 0}
      onConfirm={() => { void submit(candidates.filter(item => selection.has(item.id)).map(item => item.id)); }}
      onCancel={() => { void submit([]); }}
      content={
        <div>
          <ul className="border-y border-[var(--border-default)] py-1">
            {groupCandidates(candidates).map(([key, items]) => {
              const first = items[0]!;
              const group = first.group;
              if (!group || items.length === 1) {
                return <li key={key}>{row(first, group?.title || first.title || unnamed)}</li>;
              }
              const count = items.filter(item => selection.has(item.id)).length;
              return (
                <li key={key} className="py-1">
                  <label className="flex cursor-pointer items-center gap-2.5 px-2 py-1.5 text-13 font-medium text-[var(--confirm-title)]">
                    <Checkbox
                      checked={count === items.length}
                      indeterminate={count > 0 && count < items.length}
                      disabled={submitting}
                      onChange={event => toggle(items, event.target.checked)}
                    />
                    {group.title || unnamed}
                  </label>
                  <ul className="ps-5">
                    {items.map(item => <li key={item.id}>{row(item, item.title || unnamed)}</li>)}
                  </ul>
                </li>
              );
            })}
          </ul>
          <div className="flex items-center justify-between gap-2 px-2 pt-2">
            <label className="flex cursor-pointer items-center gap-2.5 text-13 text-[var(--confirm-title)]">
              <Checkbox
                checked={allSelected}
                indeterminate={selectedCount > 0 && !allSelected}
                disabled={submitting}
                onChange={() => toggle(candidates, !allSelected)}
              />
              {t(allSelected ? 'chat.interruptedResumeDialog.clearSelection' : 'chat.interruptedResumeDialog.selectAll')}
            </label>
            <span className="text-12 text-[var(--confirm-desc)]">
              {t('chat.interruptedResumeDialog.selectedCount', { selected: selectedCount, total: candidates.length })}
            </span>
          </div>
        </div>
      }
    />
  );
}
