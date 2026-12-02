import { parseSourceSessionTarget } from '@cindy/maker-shared/message-source';
import { recordedBotDispatchIds } from '@/features/bots/botFollowScopes';
import { botRouteForOwnedSession, readLoadedBotProfiles, remoteBotRouteForSession } from '@/features/bots/botSessionOwners';
import { ensureBotProfilesLoaded } from '@/features/bots/botStore';
import { readRemoteBots } from '@/features/bots/useRemoteBots';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { get as readSession } from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import type { SessionCreatedBy } from '../../../../shared/sessionOrigin';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { addGlobalDispatchedTaskTab, setActiveGlobalTabId } from '../globalTabs';
import { parseDispatchedTaskTabState } from '../dispatchedTaskTabState';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { requestRightSidebarVisibility } from './sidebarCommands';

/** Open or focus the original task without replacing the main conversation. */
export async function openDispatchedTaskTab(sessionId: string, deviceId?: string | null, isCurrent = () => true): Promise<void> {
  const owner = getDataOwnerGeneration();
  const remote = deviceId && deviceId !== 'local' && deviceId !== getCurrentAuthDeviceId() ? deviceId : null;
  const target = parseDispatchedTaskTabState({ sessionId, deviceId: remote });
  if (!target) throw new Error('INVALID_PARAMS');
  const route = await routeSidebarCommand({
    type: 'open-dispatched-task',
    ...target,
    ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
  });
  if (!isDataOwnerGenerationCurrent(owner) || !isCurrent() || route === 'routed') return;
  if (route !== 'attached') throw new Error('HOST_NOT_READY');
  const tab = addGlobalDispatchedTaskTab(target);
  if (!tab) throw new Error('RIGHT_SIDEBAR_TOO_MANY_TABS');
  if (isTabPoppedOut(tab.id)) {
    await window.electronAPI.sidebarTabWindow.focus(tab.id);
    return;
  }
  setActiveGlobalTabId(tab.id);
  requestRightSidebarVisibility('open');
}

interface DispatchTarget {
  sessionId: string;
  deviceId?: string | null;
  task?: Pick<Session, 'createdBySession'>;
  origin?: SessionCreatedBy;
  /** From a host-verified dispatch notice, roster membership, or Workbench receipt. */
  confirmed?: boolean;
}

function remoteDevice(deviceId: string | null | undefined, self: string | null): string | undefined {
  return deviceId && deviceId !== 'local' && deviceId !== self ? deviceId : undefined;
}

/** Chat receipts, glance, and Workbench share the same dispatch check. An
 * existing ordinary task handed a message still uses that entry's old route. */
export async function openDispatchedTaskIfKnown(
  target: DispatchTarget,
  navigate: (route: string) => void,
  isCurrent: () => boolean,
): Promise<boolean> {
  const owner = getDataOwnerGeneration();
  const current = () => isCurrent() && isDataOwnerGenerationCurrent(owner);
  const { sessionId } = target;
  const self = getCurrentAuthDeviceId();
  const device = remoteDevice(target.deviceId, self);
  const remoteBots = readRemoteBots();
  const task = target.task ?? (device
    ? remoteProjectsStore.getDeviceSessions(device).find(row => row.id === sessionId)
    : sessionsStore.findById(sessionId) ?? (target.origin ? null : await readSession(sessionId).catch(() => null)));
  if (!current()) return true;
  const origin = target.origin ?? task?.createdBySession;
  const remoteOwners = remoteBots.filter(bot => bot.deviceId === device &&
    bot.delegatedSessionIds?.some(id => {
      const child = parseSourceSessionTarget(id);
      return child?.sessionId === sessionId && (!child.deviceId || child.deviceId === device);
    }));
  const recorded = origin?.botId || remoteOwners.length ? [] : await recordedBotDispatchIds(sessionId, device);
  if (!current()) return true;
  if (!target.confirmed && !origin?.botId && !recorded.length && !remoteOwners.length) return false;

  let route: string | undefined;
  if (origin?.botId) {
    const source = parseSourceSessionTarget(origin.sessionId);
    const sourceDevice = remoteDevice(origin.deviceId ?? source?.deviceId ?? device, self);
    if (sourceDevice && source) {
      const bot = remoteBots.find(row => row.deviceId === sourceDevice && row.id === origin.botId);
      if (bot?.sessionId) route = remoteBotRouteForSession([bot], bot.sessionId)?.route;
    }
    if (!sourceDevice) route = await localBuddyRoute(origin.botId);
  } else if (recorded.length === 1) {
    route = await localBuddyRoute(recorded[0]);
  } else if (remoteOwners.length === 1 && remoteOwners[0].sessionId) {
    route = remoteBotRouteForSession(remoteOwners, remoteOwners[0].sessionId)?.route;
  }
  if (!current()) return true;
  await openDispatchedTaskTab(sessionId, device, current);
  if (current() && route && window.location.hash.slice(1).split('?')[0] !== route) navigate(route);
  return true;
}

async function localBuddyRoute(botId: string): Promise<string | undefined> {
  const profiles = readLoadedBotProfiles() ?? await ensureBotProfilesLoaded().catch(() => []);
  const bot = profiles.find(row => row.id === botId && row.status === 'active');
  const session = bot?.sessions.find(row => row.role === 'canonical');
  return session ? botRouteForOwnedSession(profiles, session.id)?.route : undefined;
}
