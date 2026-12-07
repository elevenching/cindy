import { useState } from 'react';
import { Check, CornerUpRight, ListTree, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { openDmThreadTab } from '@/features/right-sidebar/lib/openTopicTab';
import { toast } from '@/lib/toast';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { formatTopicTabTitle } from './botGroupSidebarSession';
import { clearAgentBotActivityTarget, useAgentBotActivityTarget } from './agentBotActivityTarget';

export const agentBotActivityPhase = {
  waiting: 'waiting',
  running: 'working',
  completed: 'completed',
  failed: 'failed',
} as const;

interface ActivityScope { botId: string; sessionId: string }

export function openActivity(scope: ActivityScope, rootId: string, title?: string) {
  return openDmThreadTab({
    botId: scope.botId, rootSessionId: scope.sessionId, rootClientId: rootId,
    title: formatTopicTabTitle(title), activity: true,
  });
}

export function useEarlierAgentBotActivities(sessionId: string, rows: readonly AgentBotActivityItem[]) {
  const { t } = useTranslation();
  const [older, setOlder] = useState<AgentBotActivityItem[]>([]);
  const [olderStatus, setOlderStatus] = useState<'idle' | 'loading' | 'end'>('idle');
  const finished = rows.filter(row => row.state === 'completed' || row.state === 'failed');
  const earlier = rows.length
    ? [...finished.slice(3), ...older.filter(item => !rows.some(row => row.rootId === item.rootId))]
    : [];
  const canLoad = olderStatus !== 'end' && rows.length === 40 && Boolean(finished.length);
  const loadOlder = async () => {
    const last = older.at(-1) ?? finished.at(-1);
    if (!last || olderStatus !== 'idle') return;
    const owner = getDataOwnerGeneration();
    setOlderStatus('loading');
    try {
      const page = await window.electronAPI.maker.listAgentBotActivities({
        sessionId, olderThan: { updatedAt: last.updatedAt, rootId: last.rootId },
      });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      setOlder(previous => [...previous, ...page.filter(item => !previous.some(row => row.rootId === item.rootId))]);
      setOlderStatus(page.length === 40 ? 'idle' : 'end');
    } catch {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      setOlderStatus('idle');
      toast.error(t('bots.activity.loadFailed'));
    }
  };
  return { recent: finished.slice(0, 3), earlier, canLoad, loading: olderStatus === 'loading', loadOlder };
}

export function AgentBotActivityReceipt() {
  const { t } = useTranslation();
  return <span className="inline-flex items-center gap-1 whitespace-nowrap text-11" data-agent-bot-received="">
    <Check size={13} aria-hidden />{t('bots.duplex.received')}
  </span>;
}

export function AgentBotActivityReplyLink({ botId, sessionId, rootId }: ActivityScope & { rootId: string }) {
  const { t } = useTranslation();
  return <button type="button" onClick={() => {
    void openActivity({ botId, sessionId }, rootId).catch(() => toast.error(t('bots.dmThread.openFailed')));
  }} className="mt-2 inline-flex h-7 items-center gap-1.5 rounded-lg px-1 text-12 text-[var(--text-secondary)] hover:text-foreground focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]">
    <ListTree size={13} aria-hidden />{t('bots.duplex.viewActivity')}
  </button>;
}

export function AgentBotActivityComposerTarget({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const target = useAgentBotActivityTarget(sessionId);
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
