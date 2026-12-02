import { lazy, useSyncExternalStore } from 'react';
import { MessageCircle } from 'lucide-react';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin, TabPillRenderProps } from '../../types';
import type { DispatchedTaskTabState } from '../../dispatchedTaskTabState';

const DispatchedTaskTabBody = lazy(() => import('./DispatchedTaskTabBody'));

function DispatchedTaskTabTitle({ state, t }: TabPillRenderProps<DispatchedTaskTabState>) {
  const { deviceId, sessionId } = state;
  const title = useSyncExternalStore(
    deviceId ? remoteProjectsStore.subscribe : sessionsStore.subscribe,
    () => deviceId
      ? (remoteProjectsStore.getSessionDeviceId(sessionId) === deviceId ? remoteProjectsStore.getSessionTitle(sessionId) : null)
      : sessionsStore.getTitleById(sessionId),
  );
  return <span>{title?.trim() || t('chat.botStartedTasks.untitled')}</span>;
}

const tabKind: TabKindPlugin<DispatchedTaskTabState> = {
  kind: 'dispatched-task',
  menu: {
    kind: 'dispatched-task',
    labelKey: 'chat.botStartedTasks.untitled',
    icon: MessageCircle,
    order: 91,
    enabled: true,
    hiddenFromMenu: true,
  },
  TabPillTitle: DispatchedTaskTabTitle,
  TabBody: DispatchedTaskTabBody,
  defaultState: () => ({ sessionId: '', deviceId: null }),
};

registerTabKind(tabKind as unknown as TabKindPlugin, import.meta.hot);
