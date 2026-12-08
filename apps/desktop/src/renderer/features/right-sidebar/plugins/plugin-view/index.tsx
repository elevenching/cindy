import { GhostWorkspaceWebBody } from '@/cindy-brain/GhostWorkspaceWebBody';
import { approvedGhostWorkspaceWebOrigin } from '../../../../../shared/ghostWorkspaceWeb';
import { ghostInstallApprovalToken } from '../../../../../shared/ghost';
import { pluginSourceTooltip } from '@cindy/maker-shared/mcp-apps';

import { useContext } from 'react';
import { Puzzle } from 'lucide-react';
import { PluginUiView } from '@/cindy-brain/PluginUiView';
import { useBotProfiles } from '@/features/bots/botStore';
import { canonicalBotSession, findBotProfileForSession } from '@/features/bots/botSessionOwners';
import { DetachedBotMenuOwnerContext } from '../../botMenuOwnerContext';
import { getApprovedGhostHostUi } from '../../../../../shared/ghost';
import type { TFunction } from 'i18next';

import {
  GhostChipPanelBody,
  GhostPanelError,
  GhostWebviewBody,
} from '@/cindy-brain/ghostPanelBody';
import { useGhostRuntimeState } from '@/cindy-brain/runtimeStates';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { BuildrNavigationIcon, MAIN_VIEW_ICONS, mainViewIconName } from '@/cindy-brain/mainViewIcons';
import type { InstalledGhost } from '../../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';
import {
  effectivePluginView,
  globalTabTitleForGhost,
  type PluginViewTabState,
} from '../../globalTabs';
import { registerTabKind } from '../../registry';
import type { TabKindBodyProps, TabKindPlugin } from '../../types';

function useInstalledGhostByInstance(instanceId: string): InstalledGhost | undefined {
  return useInstalledGhosts().find((ghost) => installedGhostStoragePart(ghost) === instanceId);
}

function PluginViewTabPillTitle({ state, t }: { state: PluginViewTabState; t: TFunction }) {
  const ghost = useInstalledGhostByInstance(state.instanceId);
  return (
    <span title={ghost ? pluginSourceTooltip(ghost.manifest.name, ghost.installationSource, t, state.resourceViewId ? getApprovedGhostHostUi(ghost)?.views?.find(view => view.id === state.resourceViewId)?.title : undefined) : undefined}>
      {ghost
        ? (state.resourceViewId ? getApprovedGhostHostUi(ghost)?.views?.find(view => view.id === state.resourceViewId)?.title ?? ghost.manifest.name : globalTabTitleForGhost(ghost, effectivePluginView(state, ghost)))
        : t('rightSidebar.tabs.kinds.pluginView')}
    </span>
  );
}

function PluginViewTabPillIcon({ state }: { state: PluginViewTabState }) {
  const ghost = useInstalledGhostByInstance(state.instanceId);
  if (ghost?.manifest.id === 'buildr-workspace' && effectivePluginView(state, ghost) === 'main' &&
      approvedGhostWorkspaceWebOrigin(ghost)) {
    return <BuildrNavigationIcon size={13} strokeWidth={1.8} aria-hidden="true" />;
  }
  if (ghost?.iconDataUrl) {
    // design: intrinsic-geometry — 插件品牌图沿用 plugin-task 页签同款 13px 内容裁剪（图标自身的圆角，不是控件边框）
    return <img src={ghost.iconDataUrl} alt="" width={13} height={13} className="rounded-[3px]" />;
  }
  const Icon = MAIN_VIEW_ICONS[mainViewIconName(ghost?.manifest.mainView)];
  return <Icon size={13} />;
}

function PluginViewBody({ state, ctx, active, shellVisible }: TabKindBodyProps<PluginViewTabState>) {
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

const plugin: TabKindPlugin<PluginViewTabState> = {
  kind: 'plugin-view',
  menu: {
    kind: 'plugin-view',
    labelKey: 'rightSidebar.tabs.kinds.pluginView',
    icon: Puzzle,
    order: 90,
    enabled: true,
    hiddenFromMenu: true,
  },
  TabPillTitle: PluginViewTabPillTitle,
  TabPillIcon: PluginViewTabPillIcon,
  TabBody: PluginViewBody,
  defaultState: () => ({ instanceId: '' }),
  hydrateState: (raw) => {
    const instanceId =
      raw &&
      typeof raw === 'object' &&
      typeof (raw as { instanceId?: unknown }).instanceId === 'string'
        ? (raw as { instanceId: string }).instanceId
        : '';
    const view = (raw as { view?: unknown } | null)?.view;
    const resourceViewId = (raw as { resourceViewId?: unknown } | null)?.resourceViewId;
    const resourceInput = (raw as PluginViewTabState | null)?.resourceInput;
    if (typeof resourceViewId === 'string') return { instanceId, resourceViewId,
      ...(resourceInput && typeof resourceInput === 'object' && !Array.isArray(resourceInput) ? { resourceInput } : {}) };
    return view === 'panel' || view === 'main' ? { instanceId, view } : { instanceId };
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
