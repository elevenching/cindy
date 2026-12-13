import { ChevronRight, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { openWorkbenchTab } from '@/cindy-brain/workbenchTaskNavigation';
import { toast } from '@/lib/toast';
import { workbenchLinkTarget } from '../../../shared/buildrWorkbenchReference';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import type { BuddyActivityView } from '../../../shared/buddyActivity';
import type { BotWorkspaceTaskItem } from './useBotWorkspaceData';
import { GlanceChoices, GlancePopover, type GlanceChoice } from './GlancePicker';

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

export function ExecutionBreadcrumbs({ botName, activity, onMain, onActivity }: {
  botName: string;
  activity: AgentBotActivityItem;
  onMain(): void;
  onActivity(): void;
}) {
  const { t } = useTranslation();
  const activityTitle = activity.title || t('bots.activity.title');
  return <nav className="flex min-w-0 flex-1 items-center gap-0.5 text-12 text-[var(--text-secondary)] [@container(max-width:480px)]:flex-col [@container(max-width:480px)]:items-start">
    <div className="flex min-w-0 max-w-full items-center gap-0.5">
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
  </nav>;
}

export function DetailTitleSwitcher({
  title,
  activity,
  tasks,
  sessionId,
  selectedTaskId,
  selectedTaskDeviceId,
  onSelectTask,
  onViewAll,
}: {
  title: string;
  activity?: AgentBotActivityItem | null;
  tasks?: readonly BotWorkspaceTaskItem[];
  sessionId: string;
  selectedTaskId: string;
  selectedTaskDeviceId: string | null;
  onSelectTask(taskId: string, deviceId: string | null): void;
  onViewAll(): void;
}) {
  const { t } = useTranslation();
  const choices: GlanceChoice[] = activity
    ? activity.projects.map((project) => ({
        id: project.id,
        label: project.title,
        detail: [executionProjectLabel(project), project.cancellation ? t(`bots.activity.cancellation.${project.cancellation}`)
          : project.waitingForWorkers ? t('bots.activity.waitingForWorkers') : null].filter(Boolean).join(' · '),
        phase: project.phase,
        disabled: !project.sessionId,
        execution: true,
        selected: Boolean(project.sessionId && project.sessionId === selectedTaskId),
        extra: project.workbenchUrl ? <ExecutionWorkbench url={project.workbenchUrl} sessionId={sessionId} /> : undefined,
        onSelect: () => { if (project.sessionId) onSelectTask(project.sessionId, null); },
      }))
    : (tasks ?? []).flatMap((item): GlanceChoice[] => item.bucket ? [{
        id: item.session.id,
        label: item.session.title || item.session.id,
        detail: item.session.deviceLinkDeviceName ?? undefined,
        phase: item.bucket,
        selected: item.session.id === selectedTaskId
          && (item.session.deviceLinkDeviceId ?? null) === (selectedTaskDeviceId ?? null),
        onSelect: () => onSelectTask(item.session.id, item.session.deviceLinkDeviceId ?? null),
      }] : []);
  if (choices.length < 2) return <span className="min-w-0 truncate" title={title}>{title}</span>;
  return <GlancePopover testId="bot-task-title-switcher" label={t('bots.activity.executionSessions')} triggerTitle={title}>
    {(close) => <GlanceChoices heading={activity?.title || t('bots.activity.executionSessions')}
      empty={t(activity ? 'bots.activity.noExecutions' : 'bots.workspace.emptyTitle')}
      choices={choices.map((choice) => ({
        ...choice,
        onSelect: () => {
          close();
          choice.onSelect();
        },
      }))}
      onAll={() => {
        close();
        onViewAll();
      }} />}
  </GlancePopover>;
}
