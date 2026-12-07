import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useWindowShown } from '@/hooks/useWindowVisible';
import type { AgentBotActivityItem, AgentBotActivityQuery } from '../../../shared/agentBotActivities';

export function useAgentBotActivities(botId: string, sessionId: string, rootId?: string, enabled = true, archived = false) {
  const visible = useWindowShown();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, botId, sessionId, rootId, archived]);
  const [snapshot, setSnapshot] = useState<{ key: string; rows?: AgentBotActivityItem[]; failed?: boolean }>();
  const [retry, setRetry] = useState(0);
  const [archiveRevision, setArchiveRevision] = useState(0);
  useEffect(() => {
    if (!visible || !enabled || !sessionId) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let dirty = false;
    const activitySessions = new Set<string>();
    const usable = () => current && isDataOwnerGenerationCurrent(owner);
    const query: AgentBotActivityQuery = { sessionId, rootId, ...(archived && { archived }) };
    const read = async () => {
      if (!usable()) return;
      if (reading) { dirty = true; return; }
      reading = true;
      try {
        const rows = await window.electronAPI.maker.listAgentBotActivities(query);
        if (!usable()) return;
        activitySessions.clear();
        for (const row of rows) if (row.sessionId) activitySessions.add(row.sessionId);
        setSnapshot({ key, rows });
      } catch {
        if (usable()) setSnapshot(previous => ({ key, rows: previous?.key === key ? previous.rows : undefined, failed: true }));
      } finally {
        reading = false;
        if (dirty) { dirty = false; schedule(); }
      }
    };
    const schedule = () => {
      if (!usable() || timer !== undefined) return;
      timer = setTimeout(() => { timer = undefined; void read(); }, 120);
    };
    const events = window.electronAPI;
    const offCreated = events.localDb.messages.onCreated((payload, stamp) => {
      if (payload.sessionId === sessionId && isDataOwnerPushCurrent(stamp)) schedule();
    });
    const offDeleted = events.localDb.messages.onDeleted((payload, stamp) => {
      if (payload.sessionId === sessionId && isDataOwnerPushCurrent(stamp)) schedule();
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
      offInteraction();
      offDismissed();
      window.removeEventListener('focus', schedule);
    };
  }, [archived, botId, enabled, key, owner, retry, rootId, sessionId, visible]);
  return { ...(snapshot?.key === key && enabled ? snapshot : {}), key, archiveRevision, retry: () => setRetry(value => value + 1) };
}
