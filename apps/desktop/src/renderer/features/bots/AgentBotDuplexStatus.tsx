import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { ChatMessage } from '@/hooks/useCCAgentChat';
import type { BuddyActivityView } from '../../../shared/buddyActivity';

export function AgentBotDuplexStatus({ sessionId, botId, messages }: {
  sessionId: string;
  botId: string;
  messages: readonly ChatMessage[];
}) {
  const { t } = useTranslation();
  const [projects, setProjects] = useState<BuddyActivityView[]>([]);
  useEffect(() => {
    const owner = getDataOwnerGeneration();
    let disposed = false;
    let reading = false;
    let dirty = false;
    const refresh = async () => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      if (reading) {
        dirty = true;
        return;
      }
      reading = true;
      try {
        const result = await window.electronAPI.maker.listBuddyActivities(sessionId);
        if (result.ok && !disposed && isDataOwnerGenerationCurrent(owner)) {
          setProjects(result.activities.filter(activity => activity.phase !== 'completed' && activity.phase !== 'failed'));
        }
      } catch {
      } finally {
        reading = false;
        if (dirty) {
          dirty = false;
          void refresh();
        }
      }
    };
    const unsubscribe = window.electronAPI.maker.onBuddyActivityChanged(event => {
      if (event.botId === botId) void refresh();
    });
    void refresh();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [botId, sessionId]);

  const count = useMemo(() => {
    const active = new Set<string>();
    const roots = new Map<string, string>();
    for (const message of messages) {
      const activity = message.buddyParallel;
      if (message.role !== 'user' || activity?.surface !== 'agent-duplex') continue;
      roots.set(message.clientId, activity.rootId);
      if (activity.state === 'accepted' || activity.state === 'running') active.add(activity.rootId);
    }
    for (const project of projects) {
      if (project.requestClientId) active.add(roots.get(project.requestClientId) ?? project.id);
    }
    return active.size;
  }, [messages, projects]);

  const cancellation = count === 1 ? projects.find(project => project.cancellation)?.cancellation : undefined;
  return (
    <div role="status" className="h-5 shrink-0 px-3 text-center text-12 text-[var(--text-secondary)]">
      {cancellation ? t(`bots.activity.cancellation.${cancellation}`)
        : count === 1 && projects.some(project => project.waitingForWorkers)
        ? t('bots.activity.waitingForWorkers') : count > 0 ? t('bots.duplex.active', { count }) : null}
    </div>
  );
}
