import { GhostWorkspaceWebBody } from '@/cindy-brain/GhostWorkspaceWebBody';
import { approvedGhostWorkspaceWebOrigin } from '../../../../../shared/ghostWorkspaceWeb';
import { ghostInstallApprovalToken } from '../../../../../shared/ghost';
import { useBotProfiles } from '@/features/bots/botStore';
import { canonicalBotSession, findBotProfileForSession } from '@/features/bots/botSessionOwners';
import { DetachedBotMenuOwnerContext } from '../../botMenuOwnerContext';
import { useContext } from 'react';
import { PluginUiView } from '@/cindy-brain/PluginUiView';
import {
  GhostChipPanelBody,
  GhostPanelError,
  GhostWebviewBody,
} from '@/cindy-brain/ghostPanelBody';
import { useGhostRuntimeState } from '@/cindy-brain/runtimeStates';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import type { InstalledGhost } from '../../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';
import { effectivePluginView, type PluginViewTabState } from '../../globalTabs';
import type { TabKindBodyProps } from '../../types';

function useInstalledGhostByInstance(instanceId: string): InstalledGhost | undefined {
  return useInstalledGhosts().find((ghost) => installedGhostStoragePart(ghost) === instanceId);
}

export function PluginViewTabBody({ state, ctx, active, shellVisible }: TabKindBodyProps<PluginViewTabState>) {
  const ghost = useInstalledGhostByInstance(state.instanceId);
  const runtimeState = useGhostRuntimeState(state.instanceId);
  const bots = useBotProfiles();
  const detachedOwner = useContext(DetachedBotMenuOwnerContext);
  if (!ghost || ghost.enabled === false) return null;
  if (state.resourceViewId) return <PluginUiView chrome="panel" sizing="fill" ghost={ghost} viewId={state.resourceViewId} sessionId={null} input={state.resourceInput} />;
  if (effectivePluginView(state, ghost) === 'main' && approvedGhostWorkspaceWebOrigin(ghost)) {
    const localSessionId = !ctx.remoteHostId && ctx.deviceLinkDeviceId === null ? ctx.sessionId || null : null;
    const bot = localSessionId ? findBotProfileForSession(bots, localSessionId) : undefined;
    const isCanonicalBot = Boolean(
      (bot && canonicalBotSession(bot)?.id === localSessionId) ||
      (detachedOwner && detachedOwner.sessionId === localSessionId && detachedOwner.canonical),
    );
    return <GhostWorkspaceWebBody
      key={ghostInstallApprovalToken(ghost.approval) ?? state.instanceId}
      instanceId={state.instanceId}
      sessionId={localSessionId}
      directoryKey={isCanonicalBot ? undefined : ctx.workdir}
      tabId={ctx.tabId}
      retainedTabIds={ctx.retainedWorkspaceTabIds}
      mode="sidebar"
      visible={active !== false && shellVisible !== false}
    />;
  }
  if (runtimeState === 'crashed' || runtimeState === 'fused') {
    return <GhostPanelError ghost={ghost} state={runtimeState} />;
  }
  const view = effectivePluginView(state, ghost);
  const panelHtml =
    view === 'panel' && ghost.manifest.panel?.position !== 'tab'
      ? ghost.manifest.panel?.html
      : undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {panelHtml ? (
        <GhostChipPanelBody ghost={ghost} />
      ) : (
        <GhostWebviewBody
          ghost={ghost}
          html={ghost.manifest.mainView?.html}
          wallpaperCanvas
          allowMultiple={ghost.manifest.mainView?.multiple === true}
        />
      )}
    </div>
  );
}
