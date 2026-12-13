import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { openWorkbenchTab } from '@/cindy-brain/workbenchTaskNavigation';
import { toast } from '@/lib/toast';
import { workbenchLinkTarget } from '../../../shared/buildrWorkbenchReference';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import type { BuddyActivityView } from '../../../shared/buddyActivity';
import { GlanceChoices, GlancePopover, type GlanceChoice } from './GlancePicker';

export interface TaskTitleItem {
  session: {
    id: string;
    title: string;
    deviceLinkDeviceId?: string | null;
    deviceLinkDeviceName?: string | null;
    userSendAt?: string | null;
    lastActivityAt?: string | null;
    _count?: { messages?: number };
  };
  bucket: 'inbox' | 'working' | 'snoozed' | 'archived' | null;
  isRunning?: boolean;
}

export function isTaskTitleCandidate(session: TaskTitleItem['session']): boolean {
  const blank = session._count !== undefined
    && (session._count.messages ?? 0) === 0
    && session.userSendAt === null
    && session.lastActivityAt === null;
  return !blank;
}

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

export function DetailTitleSwitcher({
  title,
  tasks,
  selectedTaskId,
  selectedTaskDeviceId,
  onSelectTask,
  onViewAll,
}: {
  title: string;
  tasks?: readonly TaskTitleItem[];
  selectedTaskId: string;
  selectedTaskDeviceId: string | null;
  onSelectTask(taskId: string, deviceId: string | null): void;
  onViewAll(): void;
}) {
  const { t } = useTranslation();
  const selected = (item: TaskTitleItem) => item.session.id === selectedTaskId
    && (item.session.deviceLinkDeviceId ?? null) === (selectedTaskDeviceId ?? null);
  const unique = new Map<string, TaskTitleItem>();
  for (const item of tasks ?? []) {
    if (!isTaskTitleCandidate(item.session)) continue;
    const existing = unique.get(item.session.id);
    if (!existing || (selected(item) && !selected(existing))) unique.set(item.session.id, item);
  }
  const choices: GlanceChoice[] = [...unique.values()].map((item) => ({
    id: item.session.id,
    label: item.session.title || t('bots.collab.backgroundTask'),
    detail: item.session.deviceLinkDeviceName ?? undefined,
    phase: item.bucket ?? (item.isRunning ? 'working' : 'completed'),
    selected: selected(item),
    onSelect: () => onSelectTask(item.session.id, item.session.deviceLinkDeviceId ?? null),
  }));
  if (choices.length < 2) return <span className="min-w-0 truncate" title={title}>{title}</span>;
  return <GlancePopover testId="bot-task-title-switcher" label={t('bots.activity.executionSessions')} triggerTitle={title}>
    {(close) => <GlanceChoices heading={t('bots.activity.executionSessions')}
      empty={t('bots.workspace.emptyTitle')}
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
