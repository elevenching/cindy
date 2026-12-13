import { useSyncExternalStore } from 'react';
import { ChevronRight, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { openWorkbenchTab } from '@/cindy-brain/workbenchTaskNavigation';
import { getBucket, subscribe } from '@/features/right-sidebar/store';
import { toast } from '@/lib/toast';
import { workbenchLinkTarget } from '../../../shared/buildrWorkbenchReference';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import type { BuddyActivityView } from '../../../shared/buddyActivity';
import { GlanceChoices, GlancePopover } from './GlancePicker';

export function executionProjectLabel(project: BuddyActivityView) {
  return project.projectName?.trim() || project.projectPath?.trim().split(/[\\/]/).filter(Boolean).at(-1);
}

export function ExecutionWorkbench({ url, sessionId }: { url: string; sessionId: string }) {
  const { t } = useTranslation();
  const open = async () => {
    try {
      const target = workbenchLinkTarget(url);
      if (target && await openWorkbenchTab(sessionId, target).catch(() => false)) return;
      const result = await window.electronAPI.openExternal(url);
      if (result && 'success' in result && !result.success) toast.error(t('bots.activity.openFailed'));
    } catch {
      toast.error(t('bots.activity.openFailed'));
    }
  };
  return <button type="button" aria-label={t('bots.activity.openWorkbench')} title={t('bots.activity.openWorkbench')}
    onClick={() => void open()}
    className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
    <ExternalLink size={13} aria-hidden />
  </button>;
}

interface ExecutionPickerProps {
  currentTitle?: string;
  sessionId: string;
  activity: AgentBotActivityItem;
  onSelect(id: string): void;
  onAll(): void;
}

export function ExecutionBreadcrumbs({ botName, onMain, onActivity, ...picker }: ExecutionPickerProps & {
  botName: string;
  currentTitle: string;
  onMain(): void;
  onActivity(): void;
}) {
  const { t } = useTranslation();
  const activityTitle = picker.activity.title || t('bots.activity.title');
  return <nav className="flex min-w-0 flex-1 items-center gap-0.5 text-12 text-[var(--text-secondary)] [@container(max-width:480px)]:flex-col [@container(max-width:480px)]:items-start">
    <div className="flex min-w-0 max-w-[45%] shrink-0 items-center gap-0.5 [@container(max-width:480px)]:max-w-full">
      <button type="button" className="min-h-7 shrink-0 rounded px-1 hover:bg-[var(--surface-hover)]"
        title={botName} onClick={onMain}>
        {t('bots.activity.mainChat')}
      </button>
      <ChevronRight size={12} aria-hidden className="shrink-0" />
      <button type="button" title={activityTitle} className="min-h-7 min-w-0 truncate rounded px-1 hover:bg-[var(--surface-hover)]"
        onClick={onActivity}>
        {activityTitle}
      </button>
    </div>
    <ChevronRight size={12} aria-hidden className="shrink-0 [@container(max-width:480px)]:hidden" />
    <ExecutionPicker {...picker} />
  </nav>;
}

export function ExecutionPicker({ sessionId, activity, currentTitle, onSelect, onAll }: ExecutionPickerProps) {
  const { t } = useTranslation();
  const selected = useSyncExternalStore(
    notify => subscribe(id => { if (sessionId === id) notify(); }),
    () => {
      const state = getBucket(sessionId).tabs.find(tab => tab.kind === 'bot-glance')?.state;
      return state && typeof state === 'object' && 'selectedTaskId' in state &&
        !('selectedTaskDeviceId' in state && state.selectedTaskDeviceId) ? state.selectedTaskId : undefined;
    },
  );
  return <GlancePopover label={t('bots.activity.executionSessions')} triggerTitle={currentTitle} key={activity.rootId}>
    {close => <GlanceChoices heading={activity.title || t('bots.activity.executionSessions')}
      empty={t('bots.activity.noExecutions')}
      choices={activity.projects.map(project => {
        const { sessionId: taskId } = project;
        const status = project.cancellation ? t(`bots.activity.cancellation.${project.cancellation}`)
          : project.waitingForWorkers ? t('bots.activity.waitingForWorkers') : null;
        return {
          id: project.id,
          label: project.title || t('bots.activity.openSession'),
          detail: [executionProjectLabel(project), status].filter(Boolean).join(' · '),
          phase: project.phase,
          disabled: !taskId,
          execution: true,
          selected: Boolean(taskId && selected === taskId),
          extra: project.workbenchUrl && <ExecutionWorkbench url={project.workbenchUrl} sessionId={sessionId} />,
          onSelect: () => { if (taskId) { close(); onSelect(taskId); } },
        };
      })}
      onAll={() => { close(); onAll(); }} />}
  </GlancePopover>;
}
