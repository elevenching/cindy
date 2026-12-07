import { useState } from 'react';
import { Check, ChevronRight, CornerUpRight, ListTree, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { openDmThreadTab } from '@/features/right-sidebar/lib/openTopicTab';
import { toast } from '@/lib/toast';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { formatTopicTabTitle } from './botGroupSidebarSession';
import { useAgentBotActivities } from './useAgentBotActivities';
import { clearAgentBotActivityTarget, setAgentBotActivityTarget, useAgentBotActivityTarget } from './agentBotActivityTarget';

export const agentBotActivityPhase = {
  waiting: 'waiting',
  running: 'working',
  completed: 'completed',
  failed: 'failed',
} as const;

interface ActivityScope { botId: string; sessionId: string }

function openActivity(scope: ActivityScope, rootId: string, title?: string) {
  return openDmThreadTab({
    botId: scope.botId, rootSessionId: scope.sessionId, rootClientId: rootId,
    title: formatTopicTabTitle(title), activity: true,
  });
}

export function AgentBotActivityList({ botId, sessionId }: ActivityScope) {
  const { t } = useTranslation();
  const { rows, failed, retry } = useAgentBotActivities(botId, sessionId);
  const [expanded, setExpanded] = useState(false);
  const [older, setOlder] = useState<AgentBotActivityItem[]>([]);
  const [olderStatus, setOlderStatus] = useState<'idle' | 'loading' | 'end'>('idle');
  const selected = useAgentBotActivityTarget(sessionId);
  const title = (item: AgentBotActivityItem) => item.title || t('bots.activity.title');
  const open = (item: AgentBotActivityItem) => {
    void openActivity({ botId, sessionId }, item.rootId, title(item)).catch(() => toast.error(t('bots.dmThread.openFailed')));
  };
  const renderItem = (item: AgentBotActivityItem) => (
    <div key={item.rootId} data-agent-activity-state={item.state} className="group/activity flex min-w-0 items-center rounded-lg hover:bg-sidebar-item-hover">
      <button type="button" onClick={() => open(item)} className="flex min-w-0 flex-1 flex-col rounded-lg px-2 py-1 text-left focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]">
        <span className="w-full truncate text-13" title={title(item)}>{title(item)}</span>
        <span className="text-11 text-[var(--sidebar-list-muted)]">{t(`bots.activity.phase.${agentBotActivityPhase[item.state]}`)}</span>
      </button>
      {item.canSupplement && <button type="button" aria-pressed={selected?.rootId === item.rootId}
        aria-label={t('bots.duplex.supplementTo', { title: title(item) })} title={t('bots.duplex.supplement')}
        onClick={() => setAgentBotActivityTarget(sessionId, item.rootId, title(item))}
        className="mr-1 grid size-7 shrink-0 place-items-center rounded-lg text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover hover:text-foreground aria-pressed:text-foreground">
        <CornerUpRight size={14} aria-hidden />
      </button>}
    </div>
  );
  if (!rows?.length) return failed ? <button type="button" onClick={retry}
    className="px-2 py-1 text-left text-12 text-[var(--sidebar-list-muted)]">{t('bots.activity.loadFailed')} · {t('bots.activity.retry')}</button> : null;

  const active = rows.filter(row => row.state === 'waiting' || row.state === 'running')
    .sort((a, b) => Number(b.state === 'waiting') - Number(a.state === 'waiting'));
  const finished = rows.filter(row => row.state === 'completed' || row.state === 'failed');
  const earlier = [...finished.slice(3), ...older.filter(item => !rows.some(row => row.rootId === item.rootId))];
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
      setOlder(previous => [...previous, ...page]);
      setOlderStatus(page.length === 40 ? 'idle' : 'end');
    } catch {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      setOlderStatus('idle');
      toast.error(t('bots.activity.loadFailed'));
    }
  };
  return (
    <section className="mt-2 border-t border-[var(--border-default)] pt-2" aria-label={t('bots.activity.title')}>
      <div className="flex items-center gap-2 px-2 pb-1 text-12 font-medium text-[var(--sidebar-list-muted)]">
        {t('bots.activity.title')}
        {active.length > 0 && <span aria-label={t('bots.duplex.active', { count: active.length })}>{active.length}</span>}
      </div>
      {active.map(renderItem)}
      {finished.slice(0, 3).map(renderItem)}
      {(earlier.length > 0 || canLoad) && <>
        <button type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}
          className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-12 text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover">
          <ChevronRight size={12} aria-hidden className={expanded ? 'rotate-90' : undefined} />{t('bots.duplex.earlierActivities')}
        </button>
        {expanded && earlier.map(renderItem)}
        {expanded && canLoad && <button type="button" disabled={olderStatus === 'loading'} onClick={() => void loadOlder()}
          className="h-7 w-full rounded-lg px-2 text-left text-12 text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover">
          {t(olderStatus === 'loading' ? 'bots.activity.loading' : 'bots.duplex.moreActivities')}
        </button>}
      </>}
    </section>
  );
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
