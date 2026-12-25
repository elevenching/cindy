import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { openDmThreadTab } from '@/features/right-sidebar/lib/openTopicTab';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { AgentBotActivityArchiveRequest, AgentBotActivityItem, AgentBotActivityQuery } from '../../../shared/agentBotActivities';
import { formatTopicTabTitle } from './botGroupSidebarSession';
import { clearAgentBotActivityTarget, clearAgentBotActivityTargetForRoot, useAgentBotActivityTarget } from './agentBotActivityTarget';
import { AgentBotGoalReference, requestAgentBotGoalReferenceLocate } from './AgentBotGoalReference';
import { useAgentBotActivities } from './useAgentBotActivities';

export const agentBotActivityPhase = {
  waiting: 'waiting',
  running: 'working',
  reviewing: 'reviewing',
  completed: 'completed',
  failed: 'failed',
} as const;

interface ActivityScope { botId: string; sessionId: string }

export function useAgentBotActivityActions(sessionId: string, reload: () => void) {
  const { t } = useTranslation();
  const applying = useRef(false);
  const [pending, setPending] = useState<{ rootId: string; closing: boolean }>();
  const change = async (item: AgentBotActivityItem, action: AgentBotActivityArchiveRequest['action']) => {
    if (applying.current || (action === 'closeout' && item.closeoutInProgress)) return;
    const owner = getDataOwnerGeneration();
    applying.current = true;
    setPending({ rootId: item.rootId, closing: action === 'closeout' });
    try {
      const request = { sessionId, rootId: item.rootId };
      const result = await window.electronAPI.maker.changeAgentBotActivityArchive(action === 'restore'
        ? { ...request, action } : { ...request, action, updatedAt: item.updatedAt });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (action !== 'restore' && result === 'ok') {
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
  return { pending: pending?.rootId, closing: pending?.closing, change };
}

export function AgentBotCloseoutProgress({ item, working }: { item: AgentBotActivityItem; working?: boolean }) {
  const { t } = useTranslation();
  const receipt = item.closeout;
  const inProgress = working || item.closeoutInProgress;
  const lifecycle = item.lifecycle;
  const lifecyclePending = item.archivedAt === undefined && lifecycle !== undefined
    && ['pending', 'cleaning', 'archiving'].includes(lifecycle.phase);
  const lifecycleFailed = item.archivedAt === undefined && lifecycle?.phase === 'failed';
  const legacyProtected = receipt?.items.some(entry => entry.state === 'retained' && entry.reason === 'protected') ?? false;
  if (item.goalLoop?.state === 'waiting_system' || item.archivedAt !== undefined || (!inProgress && !lifecyclePending && !lifecycleFailed
    && (!receipt || receipt.phase === 'completed' && !legacyProtected))) return null;
  const issues = inProgress ? [] : receipt?.items.filter(entry => entry.state === 'pending'
    || (entry.state === 'retained' && entry.reason === 'protected')) ?? [];
  const blockers = lifecycleFailed ? lifecycle?.blockers ?? [] : [];
  const status = lifecycleFailed ? 'lifecycleArchiveFailed'
    : lifecyclePending ? 'lifecyclePending'
    : inProgress && item.closeoutWaitingForTask ? 'waitingForCloseoutTask'
    : inProgress ? 'closing' : receipt?.failure ? `closeoutFailure.${receipt.failure}`
    : receipt?.phase === 'working' ? 'closeoutFailure.interrupted'
    : receipt?.phase === 'ready' ? 'closeoutFailure.publication' : 'closeoutPending';
  return <div role="status" className="px-2 py-1 text-12 text-[var(--text-secondary)]">
    {status === 'closeoutPending' && !issues.length && receipt?.summary?.trim()
      ? receipt.summary : t(`bots.activity.${status}`)}
    {blockers.length > 0 ? <ul className="mt-1">
      {blockers.map((entry, index) => <li className="break-words" key={(entry.sessionId ?? '') + index}>
        {entry.title ?? entry.sessionId} · {t(`bots.activity.closeoutReason.${entry.code}`)}
      </li>)}
    </ul> : issues.length > 0 && <ul className="mt-1">
      {issues.map(entry => <li className="break-words" key={entry.sessionId + (entry.resource ?? '')}>
        {item.projects.find(task => task.sessionId === entry.sessionId)?.title || entry.title} · {t(`bots.activity.closeoutReason.${entry.reason ?? 'unverified'}`)}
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

export function AgentBotActivityComposerTarget({ sessionId, botId }: { sessionId: string; botId?: string }) {
  const target = useAgentBotActivityTarget(sessionId);
  const { rows } = useAgentBotActivities(botId ?? '', sessionId, target?.rootId, Boolean(botId && target));
  useEffect(() => {
    if (!botId || !target || !rows) return;
    if (!rows[0]?.canSupplement) clearAgentBotActivityTarget(target);
  }, [botId, rows, target]);
  const messageId = rows?.[0]?.sourceClientId ?? target?.rootId;
  return target ? <AgentBotActivityReference
    goalId={target.rootId}
    messageId={messageId}
    title={rows?.[0]?.title || target.title}
    onLocate={() => messageId && requestAgentBotGoalReferenceLocate(sessionId, messageId)}
    onClear={() => clearAgentBotActivityTarget(target)}
  /> : null;
}

export function AgentBotActivityReference({ goalId, messageId, title, onClear, onLocate, className }: {
  goalId?: string;
  messageId?: string;
  title: string;
  onClear?: () => void;
  onLocate?: () => void;
  className?: string;
}) {
  return <AgentBotGoalReference
    goalId={goalId ?? title}
    messageId={messageId}
    title={title}
    onLocate={onLocate}
    onClear={onClear}
    className={cn('px-2', className)}
  />;
}
