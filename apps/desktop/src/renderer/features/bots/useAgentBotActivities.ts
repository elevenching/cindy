import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { MAX_AGENT_BOT_ACTIVITY_QUERY_ROOTS, type AgentBotActivityItem, type AgentBotActivityQuery } from '../../../shared/agentBotActivities';

export function useAgentBotActivities(botId: string, sessionId: string, rootId?: string, enabled = true, includeTranscript = false, archived = false, rootIdsKey?: string) {
  const visible = useWindowShown();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, botId, sessionId, rootId, includeTranscript, archived, rootIdsKey]);
  const summaryScope = rootIdsKey ? JSON.stringify([owner.dataOwnerId, owner.generation, botId, sessionId]) : undefined;
  const [snapshot, setSnapshot] = useState<{ key: string; summaryScope?: string; rows?: AgentBotActivityItem[]; failed?: boolean; pageCount?: number }>();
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
    const activitySessions = new Set<string>();
    const executionSessions = new Set<string>();
    const updatedDuringRead = new Set<string>();
    const usable = () => current && isDataOwnerGenerationCurrent(owner);
    const query: AgentBotActivityQuery = { sessionId, botId, rootId, ...(includeTranscript && { transcript: {} }), ...(archived && { archived }) };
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
        const rows = batches
          ? (await Promise.all(batches.map(batch => window.electronAPI.maker.listAgentBotActivities({ botId, sessionId, rootIds: batch })))).flat()
          : await window.electronAPI.maker.listAgentBotActivities(query);
        if (!usable() || dirty) return;
        const detail = rows[0];
        if (detail?.transcript) {
          let { next } = detail.transcript;
          const pages = [detail.transcript.messages];
          for (let index = 1; next && index < pageCount; index += 1) {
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
          detail.transcript = { ...detail.transcript, next, messages: pages.reverse().flat() };
        }
        activitySessions.clear();
        executionSessions.clear();
        for (const row of rows) {
          if (row.sessionId) activitySessions.add(row.sessionId);
          if (includeTranscript) {
            for (const project of row.projects) if (project.sessionId) executionSessions.add(project.sessionId);
          }
        }
        if ([...updatedDuringRead].some(id => activitySessions.has(id) || executionSessions.has(id))) dirty = true;
        setSnapshot({ key, summaryScope, rows, pageCount });
      } catch {
        if (usable()) setSnapshot(previous => (previous?.key === key && includeTranscript)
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
      if (payload.sessionId === sessionId && isDataOwnerPushCurrent(stamp)) invalidateTranscript();
    });
    const offPatched = events.localDb.sessionsPush?.onPatched(({ sessionId: id, patch }, stamp) => {
      if (!isDataOwnerPushCurrent(stamp)) return;
      if (id === sessionId && ('clearedAt' in patch || 'status' in patch)) invalidateTranscript();
      else if ('title' in patch || 'status' in patch) {
        if (id === sessionId || activitySessions.has(id) || executionSessions.has(id)) schedule();
        else if (reading) updatedDuringRead.add(id);
      }
    });
    const offProject = events.maker.onBuddyActivityChanged((event, stamp) => {
      if (event.botId !== botId || !isDataOwnerPushCurrent(stamp)) return;
      if (event.archiveChanged) setArchiveRevision(value => value + 1);
      schedule();
    });
    const onInteraction = (payload: unknown) => {
      const id = (payload as { sessionId?: unknown } | null)?.sessionId;
      if (typeof id === 'string' && activitySessions.has(id)) schedule();
    };
    const offInteraction = events.maker.onInteractionRequest(onInteraction);
    const offDismissed = events.maker.onInteractionDismissed(onInteraction);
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
      window.removeEventListener('focus', schedule);
    };
  }, [archived, botId, enabled, includeTranscript, key, owner, pageCount, retry, rootId, rootIdsKey, sessionId, summaryScope, visible]);
  const current = enabled && (snapshot?.key === key || (summaryScope && snapshot?.summaryScope === summaryScope)) ? snapshot : undefined;
  const canLoadMore = Boolean(current?.rows?.[0]?.transcript?.next);
  const loadingMore = pageCount > 1 && current?.pageCount !== pageCount && !current?.failed;
  const loadMore = useCallback(async () => {
    if (!canLoadMore || loadingMore) return false;
    setRequested({ key, count: pageCount + 1 });
    return true;
  }, [canLoadMore, key, loadingMore, pageCount]);
  return { ...current, key, archiveRevision, loadMore, loadingMore, retry: () => setRetry(value => value + 1) };

}
