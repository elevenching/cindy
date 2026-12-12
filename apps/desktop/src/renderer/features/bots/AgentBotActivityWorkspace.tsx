import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, CornerUpRight, ListTree, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { openDmThreadTab } from '@/features/right-sidebar/lib/openTopicTab';
import { toast } from '@/lib/toast';
import type { AgentBotActivityArchiveRequest, AgentBotActivityItem, AgentBotActivityQuery } from '../../../shared/agentBotActivities';
import { parallelBuddyTargets, type AgentBotInputTarget, type ParallelBuddyMeta } from '../../../shared/buddyParallelDm';
import { formatTopicTabTitle } from './botGroupSidebarSession';
import { clearAgentBotActivityTarget, clearAgentBotActivityTargetForRoot, useAgentBotActivityTarget } from './agentBotActivityTarget';
import { useAgentBotActivities } from './useAgentBotActivities';

export const agentBotActivityPhase = {
  waiting: 'waiting',
  running: 'working',
  completed: 'completed',
  failed: 'failed',
} as const;

interface ActivityScope { botId: string; sessionId: string }

export function useAgentBotActivityActions(sessionId: string, reload: () => void) {
  const { t } = useTranslation();
  const applying = useRef(false);
  const [pending, setPending] = useState<string>();
  const change = async (item: AgentBotActivityItem, action: AgentBotActivityArchiveRequest['action']) => {
    if (applying.current) return;
    const owner = getDataOwnerGeneration();
    applying.current = true;
    setPending(item.rootId);
    try {
      const request = { sessionId, rootId: item.rootId };
      const result = await window.electronAPI.maker.changeAgentBotActivityArchive(action === 'restore'
        ? { ...request, action } : { ...request, action, updatedAt: item.updatedAt });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if ((action === 'archive' || action === 'closeout') && (result === 'ok' || result === 'pending')) {
        clearAgentBotActivityTargetForRoot(sessionId, item.rootId);
      }
      if (result === 'busy') toast.error(t('bots.activity.archiveBusy'));
      if (result === 'changed') toast.error(t('bots.activity.archiveChanged'));
      if (result !== 'ok') reload();
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) {
        toast.error(t(action === 'closeout' ? 'bots.activity.closeoutFailed' : 'bots.activity.archiveFailed'));
        reload();
      }
    } finally {
      applying.current = false;
      setPending(undefined);
    }
  };
  return { pending, change };
}

export function AgentBotCloseoutProgress({ item, working }: { item: AgentBotActivityItem; working?: boolean }) {
  const { t } = useTranslation();
  const receipt = item.closeout;
  const inProgress = working || item.closeoutInProgress;
  if (!inProgress && (!receipt || receipt.phase === 'completed' || item.archivedAt !== undefined)) return null;
  const issues = receipt?.items.filter(entry => entry.state === 'pending') ?? [];
  const status = inProgress ? 'closing' : receipt?.failure ? `closeoutFailure.${receipt.failure}`
    : receipt?.phase === 'working' ? 'closeoutFailure.interrupted'
    : receipt?.phase === 'ready' ? 'closeoutFailure.publication' : 'closeoutPending';
  return <div role="status" className="px-2 py-1 text-12 text-[var(--text-secondary)]">
    {t(`bots.activity.${status}`)}
    {issues.length > 0 && <ul className="mt-1">
      {issues.map(entry => <li className="break-words" key={entry.sessionId + (entry.resource ?? '')}>
        {entry.title} · {t(`bots.activity.closeoutReason.${entry.reason ?? 'unverified'}`)}
      </li>)}
    </ul>}
  </div>;
}

export function openActivity(scope: ActivityScope, rootId: string, title?: string) {
  return openDmThreadTab({
    botId: scope.botId, rootSessionId: scope.sessionId, rootClientId: rootId,
    title: formatTopicTabTitle(title), activity: true,
  });
}

const ACTIVITY_FETCH_LIMIT = 40;

function isFinishedActivity(item: AgentBotActivityItem) {
  return item.state === 'completed' || item.state === 'failed';
}

export function useEarlierAgentBotActivities(sessionId: string, rows: readonly AgentBotActivityItem[], archived = false) {
  const { t } = useTranslation();
  type Cursor = NonNullable<AgentBotActivityQuery['olderThan']>;
  const [history, setHistory] = useState<{ rows: AgentBotActivityItem[]; next: Cursor | null }>();
  const [loading, setLoading] = useState(false);
  const requestPending = useRef(false);
  const recentIds = new Set(rows.map(row => row.rootId));
  const items = [...rows, ...(history?.rows.filter(row => !recentIds.has(row.rootId)) ?? [])];
  const finished = archived ? items : items.filter(isFinishedActivity);
  const lastRecent = archived ? rows.at(-1) : rows.findLast(isFinishedActivity);
  const cursorFor = (row: AgentBotActivityItem): Cursor => ({
    rootId: row.rootId, updatedAt: archived ? row.archivedAt ?? row.updatedAt : row.updatedAt,
  });
  const initialCursor = rows.length < ACTIVITY_FETCH_LIMIT ? null : lastRecent
    ? cursorFor(lastRecent)
    : { rootId: '~', updatedAt: Number.MAX_SAFE_INTEGER };
  const next = history ? history.next : initialCursor;

  const loadOlder = async (minimum: number): Promise<number | undefined> => {
    if (!next || requestPending.current) return;
    const owner = getDataOwnerGeneration();
    requestPending.current = true;
    setLoading(true);
    let cursor: Cursor | null = next;
    let finishedCount = finished.length;
    const known = new Set(items.map(row => row.rootId));
    const older = [...(history?.rows ?? [])];
    try {
      while (cursor && finishedCount < minimum) {
        const page: AgentBotActivityItem[] = await window.electronAPI.maker.listAgentBotActivities({
          sessionId, olderThan: cursor, ...(archived && { archived }),
        });
        if (!isDataOwnerGenerationCurrent(owner)) return;
        for (const item of page) {
          if (known.has(item.rootId)) continue;
          known.add(item.rootId);
          older.push(item);
          if (archived || isFinishedActivity(item)) finishedCount += 1;
        }
        const last = page.length === ACTIVITY_FETCH_LIMIT ? cursorFor(page[page.length - 1]!) : null;
        cursor = last && (last.updatedAt < cursor.updatedAt ||
          (last.updatedAt === cursor.updatedAt && last.rootId !== cursor.rootId))
          ? last
          : null;
        setHistory({ rows: [...older], next: cursor });
      }
      return finishedCount;
    } catch {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      toast.error(t('bots.activity.loadFailed'));
    } finally {
      requestPending.current = false;
      if (isDataOwnerGenerationCurrent(owner)) setLoading(false);
    }
  };
  return { items, finished, canLoad: Boolean(next), loading, loadOlder };
}

export function AgentBotActivityReceipt() {
  const { t } = useTranslation();
  return <span className="inline-flex items-center gap-1 whitespace-nowrap text-11" data-agent-bot-received="">
    <Check size={13} aria-hidden />{t('bots.duplex.received')}
  </span>;
}

export function AgentBotActivityInputStatus({ meta, botId, sessionId }: {
  meta: ParallelBuddyMeta;
  botId?: string;
  sessionId?: string;
}) {
  const { t } = useTranslation();
  if (meta.state === 'accepted' && meta.routingOutcome === 'classifying') {
    return <span role="status" className="mt-1 flex justify-end text-12 text-[var(--text-secondary)]"
      data-agent-bot-input-status="classifying">{t('bots.duplex.processing')}</span>;
  }
  const unassigned = meta.targets?.length === 0;
  const targets = parallelBuddyTargets(meta);
  const multi = Boolean(meta.targets && meta.targets.length > 1);
  const entries: Array<{
    key: string;
    rootId: string;
    state: AgentBotInputTarget['state'];
    labelKey?: string;
    failed?: boolean;
    targetLabel?: string;
  }> = [];
  if (unassigned && (meta.state === 'failed' || meta.state === 'interrupted')) {
    const failed = meta.state === 'failed';
    entries.push({ key: meta.rootId, rootId: meta.rootId, state: meta.state, failed,
      labelKey: failed ? 'bots.duplex.inputFailed' : 'bots.duplex.unconfirmed' });
  }
  for (const target of targets) {
    if (target.state === 'accepted') continue;
    const targetLabel = multi ? (target.speakerLabel || target.new?.goal) : undefined;
    if (meta.pausedAtStartup || target.pausedAtStartup) {
      if (botId && sessionId) entries.push({ key: target.rootId, rootId: target.rootId, state: target.state, targetLabel });
    } else if (target.state === 'failed') {
      entries.push({ key: target.rootId, rootId: target.rootId, state: target.state, labelKey: 'bots.duplex.inputFailed', failed: true, targetLabel });
    } else if (target.state === 'interrupted') {
      entries.push({ key: target.rootId, rootId: target.rootId, state: target.state, labelKey: 'bots.duplex.unconfirmed', targetLabel });
    } else if (target.state === 'running') {
      const labelKey = target.executionAction === 'continued'
        ? 'bots.duplex.continued'
        : target.executionAction === 'dispatched' || target.delegated
          ? 'bots.duplex.dispatched'
          : target.deliveredToActivity ? 'bots.duplex.processing' : 'bots.activity.phase.queued';
      entries.push({ key: target.rootId, rootId: target.rootId, state: target.state, labelKey, targetLabel });
    } else if (target.state === 'completed' && target.silent) {
      const labelKey = target.executionAction === 'continued'
        ? 'bots.duplex.continued'
        : target.executionAction === 'dispatched' || target.delegated
          ? 'bots.duplex.dispatched'
          : 'bots.duplex.handledSilently';
      entries.push({ key: target.rootId, rootId: target.rootId, state: target.state, labelKey, targetLabel });
    } else if (botId && sessionId) {
      entries.push({ key: target.rootId, rootId: target.rootId, state: target.state, targetLabel });
    }
  }
  if (!entries.length) return null;
  return (
    <div className="mt-1 flex flex-col items-end gap-0.5 text-12 text-[var(--text-secondary)]">
      {entries.map(entry => (
        <div
          key={entry.key}
          role={entry.labelKey ? 'status' : undefined}
          data-agent-bot-input-status={entry.labelKey ? entry.state : undefined}
          className="flex max-w-full flex-wrap items-center justify-end gap-1.5"
        >
          {entry.labelKey && (entry.state === 'failed' || entry.state === 'interrupted' ? (
            <AlertCircle
              size={13}
              aria-hidden
              className={entry.failed ? 'shrink-0 text-[var(--error-fg)]' : 'shrink-0 text-[var(--text-secondary)]'}
            />
          ) : (
            <Check size={13} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
          ))}
          {entry.targetLabel && (
            <span className="max-w-44 truncate text-[var(--text-secondary)]" title={entry.targetLabel}>
              {entry.targetLabel}
            </span>
          )}
          {entry.labelKey && <span>{t(entry.labelKey)}</span>}
          {!unassigned && botId && sessionId && (
            <button
              type="button"
              className="rounded px-1 py-0.5 text-12 text-[var(--text-secondary)] underline hover:text-foreground focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]"
              onClick={() => {
                void openActivity({ botId, sessionId }, entry.rootId, entry.targetLabel).catch(() => toast.error(t('bots.dmThread.openFailed')));
              }}
            >
              {t('bots.duplex.viewActivity')}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

export function AgentBotActivityReplyLink({ botId, sessionId, rootId, speakerLabel }: ActivityScope & { rootId: string; speakerLabel?: string }) {
  const { t } = useTranslation();
  return <button type="button" onClick={() => {
    void openActivity({ botId, sessionId }, rootId).catch(() => toast.error(t('bots.dmThread.openFailed')));
  }} className="mt-2 inline-flex h-7 items-center gap-1.5 rounded-lg px-1 text-12 text-[var(--text-secondary)] hover:text-foreground focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]">
    <ListTree size={13} aria-hidden className="shrink-0" />
    <span className="shrink-0">{t('bots.duplex.viewActivity')}</span>
    {speakerLabel && <span className="min-w-0 truncate" title={speakerLabel}>{speakerLabel}</span>}
  </button>;
}

export function AgentBotActivityComposerTarget({ sessionId, botId }: { sessionId: string; botId?: string }) {
  const { t } = useTranslation();
  const target = useAgentBotActivityTarget(sessionId);
  const { rows } = useAgentBotActivities(botId ?? '', sessionId, target?.rootId, Boolean(botId && target));
  useEffect(() => {
    if (!botId || !target || !rows) return;
    if (!rows[0]?.canSupplement) clearAgentBotActivityTarget(target);
  }, [botId, rows, target]);
  if (!target) return null;
  return <div className="flex min-w-0 items-center gap-2 px-2 text-12 text-[var(--text-secondary)]">
    <CornerUpRight size={14} aria-hidden className="shrink-0" />
    <span className="truncate" title={target.title}>{t('bots.duplex.supplementTo', { title: target.title })}</span>
    <button type="button" aria-label={t('bots.duplex.cancelSupplement')} onClick={() => clearAgentBotActivityTarget(target)}
      className="grid size-7 shrink-0 place-items-center rounded-lg hover:bg-[var(--surface-hover)]">
      <X size={14} aria-hidden />
    </button>
  </div>;
}
