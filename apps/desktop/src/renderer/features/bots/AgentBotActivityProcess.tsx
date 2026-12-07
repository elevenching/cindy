import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { SessionRouteOriginGate } from '@/features/cc-agent/SessionRouteOriginGate';
import type { TabKindBodyProps } from '@/features/right-sidebar/types';
import { openDispatchedTaskTab } from '@/features/right-sidebar/lib/openDispatchedTaskTab';
import { toast } from '@/lib/toast';
import { agentBotActivityPhase } from './AgentBotActivityWorkspace';
import { setAgentBotActivityTarget } from './agentBotActivityTarget';
import { formatTopicTabTitle, type DmThreadTabState } from './botGroupSidebarSession';
import { useAgentBotActivities } from './useAgentBotActivities';

export function AgentBotActivityProcess({ state, ctx, active = true, shellVisible = true }: TabKindBodyProps<DmThreadTabState>) {
  const { t } = useTranslation();
  const visible = active && shellVisible;
  const { rows, failed, retry } = useAgentBotActivities(state.botId, state.rootSessionId, state.rootClientId, visible);
  const activity = rows?.[0];
  const title = formatTopicTabTitle(activity?.title);
  useEffect(() => {
    if (visible && !state.title && title) ctx.patchState({ title });
  }, [ctx, state.title, title, visible]);
  if (!visible) return null;
  if (!activity) return <div className="px-4 py-3 text-13 text-[var(--text-secondary)]" role="status">
    {t(failed ? 'bots.activity.loadFailed' : rows ? 'bots.dmThread.rootUnavailable' : 'bots.activity.loading')}
    {failed && <button type="button" className="ml-2 underline" onClick={retry}>{t('bots.activity.retry')}</button>}
  </div>;
  return <div className="flex h-full min-h-0 flex-col" data-agent-activity-process={activity.rootId}>
    <div className="shrink-0 border-b border-[var(--border-default)] px-4 py-2">
      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
        <div className="min-w-0 flex-1">
          <p className="truncate text-13 font-medium" title={activity.title}>{activity.title || t('bots.activity.title')}</p>
          <p className="text-12 text-[var(--text-secondary)]">{t(`bots.activity.phase.${agentBotActivityPhase[activity.state]}`)}</p>
        </div>
        {activity.canSupplement && (
          <button type="button"
            className="min-h-7 rounded-lg px-2 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            onClick={() => setAgentBotActivityTarget(state.rootSessionId, activity.rootId, activity.title || t('bots.activity.title'))}>
            {t('bots.duplex.supplementHere')}
          </button>
        )}
      </div>
      {activity.projects.map(project => (
        <div key={project.id} className="mt-2 text-12 text-[var(--text-secondary)]">
          <button type="button" disabled={!project.sessionId} className="max-w-full truncate text-foreground underline"
            onClick={() => {
              if (project.sessionId) void openDispatchedTaskTab(project.sessionId)
                .catch(() => toast.error(t('bots.dmThread.openFailed')));
            }}>
            {project.title || t('bots.activity.openSession')}
          </button>
          <p>{t(`bots.activity.phase.${project.phase}`)}</p>
          {project.progress && <p className="line-clamp-3 whitespace-pre-line" title={project.progress}>{project.progress}</p>}
        </div>
      ))}
    </div>
    {activity.sessionId && <div className="min-h-0 flex-1">
      <SessionRouteOriginGate sessionId={activity.sessionId} ownsWindowRoute={false} explicitDeviceId="local">
        <CCAgentSessionView key={activity.sessionId} sessionIdProp={activity.sessionId} compact compactToolbar
          activityProcess hideRuntimeControls disableAutofocus navigationMode="sidebar-embedded"
          sidebarTargetSessionId={state.rootSessionId} searchJumpProp={null} />
      </SessionRouteOriginGate>
    </div>}
  </div>;
}
