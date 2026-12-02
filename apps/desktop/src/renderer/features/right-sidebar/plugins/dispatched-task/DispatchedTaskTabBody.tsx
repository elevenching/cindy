import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { SessionRouteOriginGate } from '@/features/cc-agent/SessionRouteOriginGate';
import { SidebarHostSessionProvider } from '../../lib/sidebarHostSession';
import type { TabKindBodyProps } from '../../types';
import type { DispatchedTaskTabState } from '../../dispatchedTaskTabState';

export default function DispatchedTaskTabBody({ state, ctx, active, shellVisible }: TabKindBodyProps<DispatchedTaskTabState>) {
  if (!active || shellVisible === false) return null;
  const view = (
    <SessionRouteOriginGate sessionId={state.sessionId} ownsWindowRoute={false} explicitDeviceId={state.deviceId ?? 'local'}>
      <CCAgentSessionView
        sessionIdProp={state.sessionId}
        compact
        compactToolbar
        showEmbeddedGitContext
        disableAutofocus
        navigationMode="sidebar-embedded"
        searchJumpProp={null}
        sidebarTargetSessionId={ctx.sessionId}
      />
    </SessionRouteOriginGate>
  );
  return ctx.sessionId ? <SidebarHostSessionProvider sessionId={ctx.sessionId}>{view}</SidebarHostSessionProvider> : view;
}
