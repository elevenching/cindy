import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { legacyActivityScrollKey, rememberActivityPages, restoreActivityPages } from '@/lib/sessionScrollStore';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { MAX_AGENT_BOT_ACTIVITY_QUERY_ROOTS, type AgentBotActivityItem, type AgentBotActivityQuery } from '../../../shared/agentBotActivities';

const ACTIVITY_FETCH_LIMIT = 40;

async function countArchivedByPaging(
  initialRows: readonly AgentBotActivityItem[],
  query: AgentBotActivityQuery,
): Promise<number> {
  const seen = new Set(initialRows.map(row => row.rootId));
  let cursor = initialRows.length >= ACTIVITY_FETCH_LIMIT ? initialRows.at(-1) : undefined;
  for (let pageIndex = 0; cursor && pageIndex < 1000; pageIndex += 1) {
    const page = await window.electronAPI.maker.listAgentBotActivities({
      sessionId: query.sessionId,
      botId: query.botId,
      archived: true,
      olderThan: { rootId: cursor.rootId, updatedAt: cursor.archivedAt ?? cursor.updatedAt },
    });
    let added = 0;
    for (const row of page) {
      if (seen.has(row.rootId)) continue;
      seen.add(row.rootId);
      added += 1;
    }
    if (added === 0 || page.length < ACTIVITY_FETCH_LIMIT) break;
    cursor = page.at(-1);
  }
  return seen.size;
}

export function useAgentBotActivities(botId: string, sessionId: string, target?: string | { executionSessionId: string }, enabled = true, includeTranscript = false, archived = false, rootIdsKey?: string) {
  const rootId = typeof target === 'string' ? target : undefined;
  const executionSessionId = typeof target === 'object' ? target.executionSessionId : undefined;
  const visible = useWindowShown();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, botId, sessionId, rootId, includeTranscript, archived, rootIdsKey, executionSessionId]);
  const summaryScope = rootIdsKey ? JSON.stringify([owner.dataOwnerId, owner.generation, botId, sessionId]) : undefined;
  const [snapshot, setSnapshot] = useState<{ key: string; summaryScope?: string; rows?: AgentBotActivityItem[]; archivedTotal?: number; failed?: boolean; pageCount?: number }>();
  const [retry, setRetry] = useState(0);
  const [requested, setRequested] = useState<{ key: string; count: number }>();
  const pageCount = requested?.key === key ? requested.count : 1;
  const [archiveRevision, setArchiveRevision] = useState(0);
  useEffect(() => {
    if (!visible || !enabled || !sessionId) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let dirty = false;
    const linkedSessions = new Set<string>();
    const updatedDuringRead = new Set<string>();
    const usable = () => current && isDataOwnerGenerationCurrent(owner);
    const query: AgentBotActivityQuery = { sessionId, botId, rootId, ...(executionSessionId && { executionSessionId }), ...(includeTranscript && { transcript: {} }), ...(archived && { archived }) };
    const rootIds = rootIdsKey ? JSON.parse(rootIdsKey) as string[] : undefined;
    const read = async () => {
      if (!usable()) return;
      if (reading) { dirty = true; return; }
      reading = true;
      try {
        const batches = rootIds
          ? Array.from({ length: Math.ceil(rootIds.length / MAX_AGENT_BOT_ACTIVITY_QUERY_ROOTS) }, (_, index) =>
            rootIds.slice(index * MAX_AGENT_BOT_ACTIVITY_QUERY_ROOTS, (index + 1) * MAX_AGENT_BOT_ACTIVITY_QUERY_ROOTS))
          : undefined;
        const loadRows = async (): Promise<AgentBotActivityItem[]> => batches
          ? (await Promise.all(batches.map(batch => window.electronAPI.maker.listAgentBotActivities({ botId, sessionId, rootIds: batch })))).flat()
          : await window.electronAPI.maker.listAgentBotActivities(query);
        const rows = await loadRows();
        let archivedTotal: number | undefined;
        if (archived && !rootId && !executionSessionId && !batches) {
          archivedTotal = rows[0]?.archivedTotal ?? await countArchivedByPaging(rows, query);
        }
        if (!usable() || dirty) return;
        const detail = rows[0];
        let loadedPages = 1;
        if (detail?.transcript) {
          const scrollKey = detail.sessionId || legacyActivityScrollKey(sessionId, detail.rootId);
          const depth = Math.max(pageCount, restoreActivityPages(scrollKey));
          let { next } = detail.transcript;
          const pages = [detail.transcript.messages];
          for (let index = 1; next && index < depth; index += 1) {
            const [older] = await window.electronAPI.maker.listAgentBotActivities({
              sessionId, botId, rootId, transcript: { before: next },
            });
            if (!usable() || dirty) return;
            if (!older?.transcript) {
              setSnapshot({ key, rows: [], pageCount });
              return;
            }
            next = older.transcript.next;
            pages.push(older.transcript.messages);
          }
          loadedPages = pages.length;
          rememberActivityPages(scrollKey, loadedPages);
          detail.transcript = { ...detail.transcript, next, messages: pages.reverse().flat() };
        }
        linkedSessions.clear();
        for (const row of rows) {
          if (row.sessionId) linkedSessions.add(row.sessionId);
          for (const project of row.projects) if (project.sessionId) linkedSessions.add(project.sessionId);
        }
        if ([...updatedDuringRead].some(id => linkedSessions.has(id))) dirty = true;
        setSnapshot({ key, summaryScope, rows, pageCount: loadedPages, ...(archivedTotal !== undefined ? { archivedTotal } : {}) });
      } catch {
        if (usable()) setSnapshot(previous => (previous?.key === key && (includeTranscript || executionSessionId))
          || (summaryScope && previous?.summaryScope === summaryScope)
          ? { ...previous, key, failed: true } : { key, failed: true });
      } finally {
        updatedDuringRead.clear();
        reading = false;
        if (dirty) { dirty = false; schedule(); }
      }
    };
    const schedule = () => {
      if (!usable()) return;
      if (reading) { dirty = true; return; }
      if (timer !== undefined) return;
      timer = setTimeout(() => { timer = undefined; void read(); }, 120);
    };
    const events = window.electronAPI;
    const offCreated = events.localDb.messages.onCreated((payload, stamp) => {
      if (payload.sessionId === sessionId && isDataOwnerPushCurrent(stamp)) schedule();
    });
    const invalidateTranscript = () => {
      if (includeTranscript) setSnapshot(undefined);
      schedule();
    };
    const offDeleted = events.localDb.messages.onDeleted((payload, stamp) => {
      if ((payload.sessionId === sessionId || linkedSessions.has(payload.sessionId)) && isDataOwnerPushCurrent(stamp)) invalidateTranscript();
    });
    const offPatched = events.localDb.sessionsPush?.onPatched(({ sessionId: id, patch }, stamp) => {
      if (!isDataOwnerPushCurrent(stamp)) return;
      if ((id === sessionId || linkedSessions.has(id)) && ('clearedAt' in patch || 'status' in patch)) invalidateTranscript();
      else if ('title' in patch || 'status' in patch) {
        if (id === sessionId || linkedSessions.has(id)) schedule();
        else if (reading) updatedDuringRead.add(id);
      }
    });
    const offProject = events.maker.onBuddyActivityChanged((event, stamp) => {
      if (event.replyPreview || event.botId !== botId || !isDataOwnerPushCurrent(stamp)) return;
      if (event.archiveChanged) setArchiveRevision(value => value + 1);
      schedule();
    });
    const onInteraction = (payload: unknown) => {
      const id = (payload as { sessionId?: unknown } | null)?.sessionId;
      if (typeof id !== 'string') return;
      if (linkedSessions.has(id)) schedule();
      else if (reading) updatedDuringRead.add(id);
    };
    const offInteraction = events.maker.onInteractionRequest(onInteraction);
    const offDismissed = events.maker.onInteractionDismissed(onInteraction);
    const offInput = events.maker.onInputProjection?.(onInteraction);
    window.addEventListener('focus', schedule);
    void read();
    return () => {
      current = false;
      clearTimeout(timer);
      offCreated();
      offDeleted();
      offProject();
      offPatched?.();
      offInteraction();
      offDismissed();
      offInput?.();
      window.removeEventListener('focus', schedule);
    };
  }, [archived, botId, enabled, executionSessionId, includeTranscript, key, owner, pageCount, retry, rootId, rootIdsKey, sessionId, summaryScope, visible]);
  const current = enabled && (snapshot?.key === key || (summaryScope && snapshot?.summaryScope === summaryScope)) ? snapshot : undefined;
  const canLoadMore = Boolean(current?.rows?.[0]?.transcript?.next);
  const loaded = current?.pageCount ?? 1;
  const loadingMore = canLoadMore && pageCount > loaded && !current?.failed;
  const loadMore = useCallback(async () => {
    if (!canLoadMore || loadingMore) return false;
    setRequested({ key, count: loaded + 1 });
    return true;
  }, [canLoadMore, key, loaded, loadingMore]);
  return { ...current, key, archiveRevision, loadMore, loadingMore, retry: () => setRetry(value => value + 1) };

}
