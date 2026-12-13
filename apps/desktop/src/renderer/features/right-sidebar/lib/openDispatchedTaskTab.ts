import { beginSidebarSelection } from '@/features/right-sidebar/lib/sidebarSelection';
import { parseSourceSessionTarget } from '@cindy/maker-shared/message-source';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { recordedBotDispatchIds } from '@/features/bots/botFollowScopes';
import {
  botRouteForOwnedSession,
  canonicalBotSession,
  readLoadedBotProfiles,
  remoteBotRouteForSession,
} from '@/features/bots/botSessionOwners';
import type { BotChatIdentity } from '@/features/bots/BotSessionContentHeader';
import { ensureBotProfilesLoaded, type BotProfile } from '@/features/bots/botStore';
import type { RemoteBot } from '@/features/bots/remoteBotRoster';
import { readRemoteBots } from '@/features/bots/useRemoteBots';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { get as readSession } from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import type { SessionCreatedBy } from '../../../../shared/sessionOrigin';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { revealSessionTab } from '../globalTabs';
import { addTab, ensureHydrated, getBucket, setActiveTab } from '../store';
import { getCurrentRightSidebarSessionId } from '../tabGroups';
import { parseDispatchedTaskTabState } from '../dispatchedTaskTabState';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { openBotGlanceTab } from './openBotGlanceTab';
import { requestRightSidebarVisibility } from './sidebarCommands';

export type PartnerGlanceIdentity = Pick<
  BotChatIdentity,
  'id' | 'name' | 'templateId' | 'deviceId' | 'deviceName' | 'avatar' | 'avatarColor'
>;

export interface ResolvedDispatchedTaskHost {
  hostSessionId: string | null;
  bot?: PartnerGlanceIdentity;
  route?: string;
  confirmedDispatch: boolean;
}

export interface ResolveDispatchedTaskHostInput {
  sessionId: string;
  deviceId?: string | null;
  task?: Pick<Session, 'createdBySession' | 'companion' | 'projectDir' | 'workingDir'>;
  origin?: SessionCreatedBy;
  confirmed?: boolean;
  hostSessionId?: string | null;
  fallbackHostSessionId?: string | null;
  allowFallback?: boolean;
}

export interface OpenDispatchedTaskTabOptions {
  hostSessionId?: string | null;
  fallbackHostSessionId?: string | null;
  skipAutoNavigate?: boolean;
}

interface DispatchTarget {
  sessionId: string;
  deviceId?: string | null;
  task?: Pick<Session, 'createdBySession' | 'companion' | 'projectDir' | 'workingDir'>;
  origin?: SessionCreatedBy;
  confirmed?: boolean;
  preferBotGlance?: boolean;
  fallbackHostSessionId?: string | null;
}

const inflightOpens = new Map<string, Promise<void>>();

function remoteDevice(deviceId: string | null | undefined, self: string | null): string | undefined {
  return deviceId && deviceId !== 'local' && deviceId !== self ? deviceId : undefined;
}

function localPartnerIdentity(bot: BotProfile): PartnerGlanceIdentity {
  return {
    id: bot.id,
    name: bot.name,
    templateId: bot.templateId,
    avatar: bot.avatar,
    avatarColor: bot.avatarColor,
  };
}

function remotePartnerIdentity(bot: RemoteBot): PartnerGlanceIdentity {
  return {
    id: bot.id,
    name: bot.name,
    templateId: bot.templateId,
    deviceId: bot.deviceId,
    deviceName: bot.deviceName,
    avatar: bot.avatar,
    avatarColor: bot.avatarColor,
  };
}

function localPartnerMatch(
  profiles: readonly BotProfile[],
  botId: string,
): { hostSessionId: string; bot: PartnerGlanceIdentity; route?: string } | null {
  const bot = profiles.find((row) => row.id === botId && row.status === 'active');
  if (!bot) return null;
  const session = canonicalBotSession(bot);
  if (!session) return null;
  return {
    hostSessionId: session.id,
    bot: localPartnerIdentity(bot),
    route: botRouteForOwnedSession(profiles, session.id)?.route,
  };
}

function remotePartnerMatch(
  remoteBots: readonly RemoteBot[],
  bot: RemoteBot,
): { hostSessionId: string; bot: PartnerGlanceIdentity; route?: string } | null {
  if (!bot.sessionId) return null;
  return {
    hostSessionId: bot.sessionId,
    bot: remotePartnerIdentity(bot),
    route: remoteBotRouteForSession(remoteBots, bot.sessionId)?.route,
  };
}

function findPartnerBySessionId(
  sessionId: string,
  profiles: readonly BotProfile[],
  remoteBots: readonly RemoteBot[],
): { hostSessionId: string; bot: PartnerGlanceIdentity; route?: string } | null {
  for (const profile of profiles) {
    if (profile.status !== 'active') continue;
    if (canonicalBotSession(profile)?.id === sessionId) {
      return {
        hostSessionId: sessionId,
        bot: localPartnerIdentity(profile),
        route: botRouteForOwnedSession(profiles, sessionId)?.route,
      };
    }
  }
  const remote = remoteBots.find((bot) => bot.sessionId === sessionId);
  return remote ? remotePartnerMatch(remoteBots, remote) : null;
}

function uniquePartnerByProjectDir(
  task: Pick<Session, 'projectDir' | 'workingDir'> | null | undefined,
  profiles: readonly BotProfile[],
): { hostSessionId: string; bot: PartnerGlanceIdentity; route?: string } | null {
  const folder = teammateFolderOfProjectPath(task?.projectDir ?? task?.workingDir);
  if (!folder) return null;
  const matches = profiles.filter(
    (profile) =>
      profile.status === 'active' &&
      teammateFolderName(profile.id) === folder &&
      Boolean(canonicalBotSession(profile)),
  );
  if (matches.length !== 1) return null;
  return localPartnerMatch(profiles, matches[0].id);
}

async function loadLocalProfiles(): Promise<readonly BotProfile[]> {
  return readLoadedBotProfiles() ?? (await ensureBotProfilesLoaded().catch(() => []));
}

export async function resolveDispatchedTaskHost(
  target: ResolveDispatchedTaskHostInput,
  isCurrent: () => boolean = () => true,
): Promise<ResolvedDispatchedTaskHost> {
  const self = getCurrentAuthDeviceId();
  const device = remoteDevice(target.deviceId, self);
  const remoteBots = readRemoteBots();

  if (target.hostSessionId) {
    const profiles = device ? (readLoadedBotProfiles() ?? []) : await loadLocalProfiles();
    const match = findPartnerBySessionId(target.hostSessionId, profiles, remoteBots);
    return {
      hostSessionId: target.hostSessionId,
      bot: match?.bot,
      route: match?.route,
      confirmedDispatch: true,
    };
  }

  const { sessionId } = target;
  const task =
    target.task ??
    (device
      ? remoteProjectsStore.getDeviceSessions(device).find((row) => row.id === sessionId)
      : sessionsStore.findById(sessionId) ??
        (target.origin ? null : await readSession(sessionId).catch(() => null)));
  if (!isCurrent()) {
    return { hostSessionId: null, confirmedDispatch: false };
  }

  const origin = target.origin ?? task?.createdBySession;
  const remoteOwners = remoteBots.filter(
    (bot) =>
      bot.deviceId === device &&
      bot.delegatedSessionIds?.some((id) => {
        const child = parseSourceSessionTarget(id);
        return child?.sessionId === sessionId && (!child.deviceId || child.deviceId === device);
      }),
  );
  const recorded =
    origin?.botId || remoteOwners.length
      ? []
      : await recordedBotDispatchIds(sessionId, device);
  if (!isCurrent()) {
    return { hostSessionId: null, confirmedDispatch: false };
  }

  const confirmedDispatch = Boolean(
    target.confirmed || origin?.botId || recorded.length || remoteOwners.length,
  );
  if (!confirmedDispatch && !target.allowFallback) {
    return { hostSessionId: null, confirmedDispatch: false };
  }

  if (origin?.botId) {
    const source = parseSourceSessionTarget(origin.sessionId);
    const sourceDevice = remoteDevice(origin.deviceId ?? source?.deviceId ?? device, self);
    if (sourceDevice) {
      const remoteBot = remoteBots.find(
        (row) => row.deviceId === sourceDevice && row.id === origin.botId,
      );
      const match = remoteBot ? remotePartnerMatch(remoteBots, remoteBot) : null;
      if (match) return { ...match, confirmedDispatch };
    } else {
      const profiles = await loadLocalProfiles();
      if (!isCurrent()) return { hostSessionId: null, confirmedDispatch: false };
      const match = localPartnerMatch(profiles, origin.botId);
      if (match) return { ...match, confirmedDispatch };
    }
  }

  if (recorded.length === 1) {
    const profiles = await loadLocalProfiles();
    if (!isCurrent()) return { hostSessionId: null, confirmedDispatch: false };
    const match = localPartnerMatch(profiles, recorded[0]);
    if (match) return { ...match, confirmedDispatch };
  }

  if (remoteOwners.length === 1) {
    const match = remotePartnerMatch(remoteBots, remoteOwners[0]);
    if (match) return { ...match, confirmedDispatch };
  }

  if (task?.companion?.id) {
    if (device) {
      const remoteBot = remoteBots.find(
        (row) => row.deviceId === device && row.id === task.companion?.id,
      );
      const match = remoteBot ? remotePartnerMatch(remoteBots, remoteBot) : null;
      if (match) return { ...match, confirmedDispatch };
    } else {
      const profiles = await loadLocalProfiles();
      if (!isCurrent()) return { hostSessionId: null, confirmedDispatch: false };
      const match = localPartnerMatch(profiles, task.companion.id);
      if (match) return { ...match, confirmedDispatch };
    }
  }

  if (!device && (task?.projectDir || task?.workingDir)) {
    const profiles = await loadLocalProfiles();
    if (!isCurrent()) return { hostSessionId: null, confirmedDispatch: false };
    const match = uniquePartnerByProjectDir(task, profiles);
    if (match) return { ...match, confirmedDispatch };
  }

  if (target.allowFallback === false) {
    return { hostSessionId: null, confirmedDispatch };
  }

  const fallback = target.fallbackHostSessionId ?? getCurrentRightSidebarSessionId() ?? null;
  if (!fallback) {
    return { hostSessionId: null, confirmedDispatch };
  }
  const hasUnresolvedExplicitOwner = Boolean(
    origin?.botId || recorded.length || remoteOwners.length || task?.companion?.id,
  );
  if (hasUnresolvedExplicitOwner) {
    return { hostSessionId: fallback, confirmedDispatch };
  }
  const fallbackProfiles = device
    ? (readLoadedBotProfiles() ?? [])
    : (readLoadedBotProfiles() ?? (confirmedDispatch ? await loadLocalProfiles() : []));
  if (!isCurrent()) return { hostSessionId: null, confirmedDispatch: false };
  const fallbackMatch = findPartnerBySessionId(fallback, fallbackProfiles, remoteBots);
  if (fallbackMatch) {
    return { ...fallbackMatch, confirmedDispatch };
  }
  return { hostSessionId: fallback, confirmedDispatch };
}

function findExistingDispatchedTab(hostSessionId: string, sessionId: string, deviceId: string | null) {
  return getBucket(hostSessionId).tabs.find((tab) => {
    if (tab.kind !== 'dispatched-task') return false;
    const state = parseDispatchedTaskTabState(tab.state);
    return state?.sessionId === sessionId && state.deviceId === deviceId;
  });
}

export async function openDispatchedTaskTab(
  sessionId: string,
  deviceId?: string | null,
  isCurrent = beginSidebarSelection(),
  options?: OpenDispatchedTaskTabOptions,
): Promise<void> {
  const owner = getDataOwnerGeneration();
  const current = () => isDataOwnerGenerationCurrent(owner) && isCurrent();
  const remote = deviceId && deviceId !== 'local' && deviceId !== getCurrentAuthDeviceId() ? deviceId : null;
  const target = parseDispatchedTaskTabState({ sessionId, deviceId: remote });
  if (!target) throw new Error('INVALID_PARAMS');

  const hostSessionId =
    typeof options?.hostSessionId === 'string' && options.hostSessionId.length > 0
      ? options.hostSessionId
      : (
          await resolveDispatchedTaskHost(
            {
              sessionId: target.sessionId,
              deviceId: target.deviceId,
              confirmed: true,
              fallbackHostSessionId: options?.fallbackHostSessionId,
            },
            current,
          )
        ).hostSessionId;
  if (!current()) return;
  if (!hostSessionId) throw new Error('HOST_NOT_READY');

  const route = await routeSidebarCommand({
    type: 'open-dispatched-task',
    hostSessionId,
    ...target,
    ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
  });
  if (!current()) return;
  if (route === 'routed' || route === 'queued') {
    requestRightSidebarVisibility('open', {
      sessionId: hostSessionId,
      userInitiated: true,
      ...(options?.skipAutoNavigate ? { skipNavigate: true } : {}),
    });
    return;
  }
  if (route !== 'attached') throw new Error('HOST_NOT_READY');

  if (!target.deviceId && !isSidebarWindow() && !isSidebarTabWindow()) {
    const agent = readLoadedBotProfiles()?.find(profile => profile.status === 'active'
      && profile.capabilities?.workMode === 'agent-duplex' && canonicalBotSession(profile)?.id === hostSessionId);
    if (agent) {
      await openBotGlanceTab({
        sessionId: hostSessionId, bot: localPartnerIdentity(agent), selectedTaskId: target.sessionId,
        skipAutoNavigate: options?.skipAutoNavigate,
        isCurrent: current,
      });
      return;
    }
  }

  const openKey = `${owner.dataOwnerId ?? ''}:${owner.generation}:${hostSessionId}:${target.deviceId ?? ''}:${target.sessionId}`;
  const prior = inflightOpens.get(openKey);
  if (prior) {
    await prior.catch(() => undefined);
    if (!current()) return;
  }

  const runner = (async () => {
    await ensureHydrated(hostSessionId);
    if (!current()) return;
    const existing = findExistingDispatchedTab(hostSessionId, target.sessionId, target.deviceId);
    if (existing) {
      if (isTabPoppedOut(existing.id)) {
        await window.electronAPI.sidebarTabWindow.focus(existing.id);
        return;
      }
      await setActiveTab(hostSessionId, existing.id);
      if (!current()) return;
      revealSessionTab(hostSessionId, existing.id);
    } else {
      const tab = await addTab(hostSessionId, 'dispatched-task', target, { activate: false });
      if (!current()) return;
      await setActiveTab(hostSessionId, tab.id);
      if (!current()) return;
      revealSessionTab(hostSessionId, tab.id);
    }
    requestRightSidebarVisibility('open', {
      sessionId: hostSessionId,
      userInitiated: true,
      ...(options?.skipAutoNavigate ? { skipNavigate: true } : {}),
    });
  })();

  inflightOpens.set(openKey, runner);
  try {
    await runner;
  } finally {
    if (inflightOpens.get(openKey) === runner) inflightOpens.delete(openKey);
  }
}

export async function openDispatchedTaskIfKnown(
  target: DispatchTarget,
  navigate: (route: string) => void,
  isCurrent: () => boolean,
): Promise<boolean> {
  const owner = getDataOwnerGeneration();
  const current = () => isCurrent() && isDataOwnerGenerationCurrent(owner);
  const { sessionId } = target;
  const device = remoteDevice(target.deviceId, getCurrentAuthDeviceId());
  const resolved = await resolveDispatchedTaskHost(
    {
      sessionId,
      deviceId: device,
      task: target.task,
      origin: target.origin,
      confirmed: target.confirmed,
      fallbackHostSessionId: target.fallbackHostSessionId,
    },
    current,
  );
  if (!current()) return true;
  if (!resolved.confirmedDispatch) return false;
  if (!resolved.hostSessionId) return false;

  if (target.preferBotGlance && resolved.bot) {
    await openBotGlanceTab({
      sessionId: resolved.hostSessionId,
      bot: resolved.bot,
      selectedTaskId: sessionId,
      selectedTaskDeviceId: device ?? null,
      userInitiated: true,
      skipAutoNavigate: Boolean(resolved.route),
      isCurrent: current,
    });
    if (current() && resolved.route && window.location.hash.slice(1).split('?')[0] !== resolved.route) {
      navigate(resolved.route);
    }
    return true;
  }

  await openDispatchedTaskTab(sessionId, device, current, {
    hostSessionId: resolved.hostSessionId,
    fallbackHostSessionId: target.fallbackHostSessionId,
    skipAutoNavigate: Boolean(resolved.route),
  });
  if (current() && resolved.route && window.location.hash.slice(1).split('?')[0] !== resolved.route) {
    navigate(resolved.route);
  }
  return true;
}
