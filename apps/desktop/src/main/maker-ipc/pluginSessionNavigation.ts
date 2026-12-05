import { setTimeout as delay } from 'node:timers/promises';
import { parseSessionPrUrl, prStatusKey, type SessionPrRef } from '@cindy/maker-shared';
import type { Schedule } from '@cindy/maker-scheduler';
import type { InvokeResultPayload } from '@cindy/device-link';
import { type HostProjectAliasesSnapshot, projectAliasesForSessionList } from '@cindy/maker-shared/project-alias-sync';
import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';
import { parseSessionCreatedBy, type SessionCreatedBy } from '../../shared/sessionOrigin.js';
import { prFollowStatusesForSession } from '../../shared/prFollowStatus.js';
import type { WorkbenchPullRequest } from './buildrWorkbenchBridge.js';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { extractIpcError, extractRemoteOptionalReadMiss } from '../../shared/ipcError.js';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import { isPluginObserveTaskStatus, SESSION_STATUS_PROJECTION, type PluginSessionStatus } from '../../shared/pluginObserve.js';

const BATCH_CHANNEL = 'local-db:sessions:get-many';

export interface SessionLookupPorts {
  selfDeviceId(): string | null;
  readLocal(sessionId: string): Promise<unknown>;
  readRemote(deviceId: string, sessionId: string, assertCurrent: () => void): Promise<InvokeResultPayload>;
  closeEpoch(deviceId: string): number | string;
}

function sessionTarget(
  ports: Pick<SessionLookupPorts, 'selfDeviceId' | 'closeEpoch'>,
  device: string | undefined,
  assertAuthorized: () => void,
) {
  const deviceId = device && device !== 'local' && device !== ports.selfDeviceId() ? device : undefined;
  const epoch = deviceId === undefined ? undefined : ports.closeEpoch(deviceId);
  const assertCurrent = () => {
    assertAuthorized();
    if (deviceId !== undefined && ports.closeEpoch(deviceId) !== epoch) throw new Error('REMOTE_UNAVAILABLE');
  };
  assertCurrent();
  return { deviceId, assertCurrent };
}

/** Read exactly the requested owner/session pair under the same checks as native navigation. */
export async function readPluginSession(
  ports: SessionLookupPorts,
  sessionId: string,
  device: string | undefined,
  assertAuthorized: () => void,
) {
  const { deviceId, assertCurrent } = sessionTarget(ports, device, assertAuthorized);
  let value: unknown;
  if (deviceId === undefined) {
    value = await ports.readLocal(sessionId);
  } else {
    const reply = await ports.readRemote(deviceId, sessionId, assertCurrent).catch(() => {
      assertCurrent();
      throw new Error('REMOTE_UNAVAILABLE');
    });
    assertCurrent();
    if (!reply.ok) {
      const missing = reply.error.code === 'IPC_ERROR'
        && extractIpcError(new Error(reply.error.message))?.code === 'NOT_FOUND';
      throw new Error(missing ? 'TARGET_UNAVAILABLE' : 'REMOTE_UNAVAILABLE');
    }
    value = reply.result;
  }
  assertCurrent();
  const row = value as {
    id?: unknown; status?: unknown; hiddenAt?: unknown; orcaRole?: unknown;
    orcaRemoteLead?: unknown; source?: unknown; companion?: unknown;
    title?: unknown; workspaceKind?: unknown; projectDir?: unknown; workingDir?: unknown; remoteHostId?: unknown; createdBySession?: unknown;
  } | null;
  if (row?.id !== sessionId || (row.status !== 'active' && row.status !== 'archived')
    || row.hiddenAt != null || row.orcaRole === 'worker' || row.orcaRemoteLead != null
    || row.source === 'bot' || row.source === 'review' || row.companion) {
    throw new Error('TARGET_UNAVAILABLE');
  }
  return { row, deviceId, assertCurrent };
}

export async function openPluginSession(
  ports: SessionLookupPorts & { navigate(sessionId: string, deviceId?: string): void },
  sessionId: string,
  device: string | undefined,
  assertAuthorized: () => void,
): Promise<void> {
  const target = await readPluginSession(ports, sessionId, device, assertAuthorized);
  target.assertCurrent();
  ports.navigate(sessionId, target.deviceId ?? 'local');
}

/** Workbench opens dispatched work beside the current chat after the usual owner/device checks. */
export async function openWorkbenchSession(
  ports: SessionLookupPorts & {
    hasLocalDispatchRecord(sessionId: string): Promise<boolean>;
    navigate(sessionId: string, deviceId: string, taskTab: 'dispatch' | 'if-dispatched', origin?: SessionCreatedBy): void;
  },
  sessionId: string,
  device: string | undefined,
  assertAuthorized: () => void,
): Promise<void> {
  const target = await readPluginSession(ports, sessionId, device, assertAuthorized);
  const origin = parseSessionCreatedBy(target.row.createdBySession);
  const dispatched = Boolean(origin?.botId)
    || (target.deviceId === undefined && await ports.hasLocalDispatchRecord(sessionId));
  target.assertCurrent();
  // The renderer also has the account-scoped responsibility/peer roster projections.
  if (origin?.botId) ports.navigate(sessionId, target.deviceId ?? 'local', 'dispatch', origin);
  else ports.navigate(sessionId, target.deviceId ?? 'local', dispatched ? 'dispatch' : 'if-dispatched');
}

export async function workbenchSessionWorkspaceName(
  target: Awaited<ReturnType<typeof readPluginSession>>,
  readAliases: (deviceId: string | undefined, assertCurrent: () => void) => Promise<HostProjectAliasesSnapshot | undefined>,
): Promise<string | null> {
  const { row } = target;
  const session = {
    projectDir: typeof row.projectDir === 'string' ? row.projectDir : null,
    workingDir: typeof row.workingDir === 'string' ? row.workingDir : null,
    workspaceKind: typeof row.workspaceKind === 'string' ? row.workspaceKind : null,
    remoteHostId: typeof row.remoteHostId === 'string' ? row.remoteHostId : null,
  };
  // A legacy working directory is a membership fallback only for a project session.
  if (session.workspaceKind !== 'project' && !session.projectDir) return null;
  const projectDir = sessionTaskProjectIconDirectory(session);
  if (!projectDir) return null;
  const aliases = await readAliases(target.deviceId, target.assertCurrent);
  target.assertCurrent();
  const alias = projectAliasesForSessionList(aliases, [{ ...session, projectDir }])?.aliases[0]?.alias;
  const directoryName = projectDir.replace(/[\\/]+$/g, '').split(/[\\/]/).at(-1);
  return alias ?? (directoryName || projectDir);
}


// PR details are optional. A slow peer must not use up Buildr's navigation lookup budget.
async function readOptionalWorkbenchMetadata<T>(
  remote: boolean,
  assertCurrent: () => void,
  read: (beforeSend: () => void) => Promise<T>,
): Promise<T | undefined> {
  if (!remote) return read(assertCurrent).catch(() => undefined);
  const timeout = new AbortController();
  let expired = false;
  const budget = delay(1200, undefined, { signal: timeout.signal, ref: false }).then(() => {
    expired = true;
    return undefined;
  }, () => undefined);
  try {
    return await Promise.race([budget, read(() => {
      assertCurrent();
      if (expired) throw new Error('Optional Workbench metadata read expired');
    }).catch(() => undefined)]);
  } finally {
    timeout.abort();
  }
}

/** Optional enrichment from the original session's host only. A failed read leaves navigation available. */
export async function workbenchSessionPullRequests(
  target: Awaited<ReturnType<typeof readPluginSession>>,
  readRefs: (deviceId: string | undefined, sessionId: string, assertCurrent: () => void) => Promise<readonly SessionPrRef[] | undefined>,
  readSchedules: (deviceId: string | undefined, assertCurrent: () => void) => Promise<readonly Schedule[] | undefined>,
): Promise<WorkbenchPullRequest[] | undefined> {
  target.assertCurrent();
  const sessionId = target.row.id as string;
  const remote = target.deviceId !== undefined;
  const refs = await readOptionalWorkbenchMetadata(remote, target.assertCurrent,
    guard => readRefs(target.deviceId, sessionId, guard));
  target.assertCurrent();
  if (!refs) return undefined;
  const unique = new Map<string, string>();
  for (const ref of refs) {
    if (ref?.sessionId !== sessionId || ref.removedAt != null || (ref.associationSource && ref.associationSource !== 'explicit')) continue;
    const parsed = typeof ref.url === 'string' && parseSessionPrUrl(ref.url);
    if (parsed) unique.set(prStatusKey(parsed), parsed.url);
    if (unique.size === 6) break;
  }
  if (!unique.size) return [];
  const schedules = await readOptionalWorkbenchMetadata(remote, target.assertCurrent,
    guard => readSchedules(target.deviceId, guard));
  target.assertCurrent();
  const statuses = schedules && prFollowStatusesForSession(sessionId, schedules);
  return [...unique].map(([key, url]) => ({
    url,
    followUpStatus: statuses ? statuses.get(key) ?? 'linked' : 'unknown',
  }));
}

type StatusDevice = Pick<DeviceLinkDeviceView, 'deviceId' | 'platform' | 'online' | 'controlEnabled' | 'remoteControlEnabled'>;
interface StatusPorts extends Pick<SessionLookupPorts, 'selfDeviceId' | 'closeEpoch'> {
  listDevices(): Promise<readonly StatusDevice[]>;
  readLocal(ids: string[]): Promise<PluginSessionStatus[]>;
  invoke(device: string, channel: string, args: unknown[], options: { preSend: () => void; noResultCache: true }): Promise<InvokeResultPayload>;
}

function remoteStatusError(error: unknown): Error {
  const raw = error as { code?: string; message?: string } | null;
  const message = raw?.message ?? '';
  const envelope = new Error(raw?.code && raw.code !== 'IPC_ERROR' ? `[${raw.code}] ${message}` : message);
  const ipc = extractIpcError(envelope);
  const code = (ipc?.code ?? raw?.code)?.replace(/^DEVICE_LINK_/, '');
  if (code === 'UNSUPPORTED_CAPABILITY' || code === 'VERSION_MISMATCH'
    || extractRemoteOptionalReadMiss(envelope, BATCH_CHANNEL)
    || (code === 'INVALID_PARAMS' && /^sessionIds must be an array of at most \d+ ids$/.test(ipc?.message ?? ''))) {
    return new Error('UNSUPPORTED_CAPABILITY');
  }
  if ((code === 'IPC_ERROR' && message === 'PERMISSION_DENIED')
    || ['ACCESS_REVOKED', 'REMOTE_DISABLED', 'UNAUTHORIZED', 'PERMISSION_DENIED', 'CONTROL_DISABLED', 'CHANNEL_NOT_ALLOWED'].includes(code ?? '')) {
    return new Error('PERMISSION_DENIED');
  }
  return new Error('REMOTE_UNAVAILABLE');
}

/** Read a single physical device. Missing/hidden ids have no entry; transport failures have no statuses. */
export async function readPluginSessionStatuses(
  ports: StatusPorts, ids: string[], device: string | undefined, assertAuthorized: () => void,
): Promise<PluginSessionStatus[]> {
  const { deviceId, assertCurrent } = sessionTarget(ports, device, assertAuthorized);
  if (!deviceId) return ports.readLocal(ids);
  const devices = await ports.listDevices().catch(error => { assertAuthorized(); throw remoteStatusError(error); });
  assertCurrent();
  const target = devices.find(row => row.deviceId === deviceId && !isMobilePlatform(row.platform));
  if (!target || !target.online) throw new Error('REMOTE_UNAVAILABLE');
  if (!target.controlEnabled || !target.remoteControlEnabled) throw new Error('PERMISSION_DENIED');
  const reply = await ports.invoke(deviceId, BATCH_CHANNEL, [{ projection: SESSION_STATUS_PROJECTION, ids }], {
    preSend: assertCurrent, noResultCache: true,
  }).catch(error => { assertAuthorized(); throw remoteStatusError(error); });
  assertAuthorized();
  if (!reply.ok) throw remoteStatusError(reply.error);
  assertCurrent();
  const rows = (reply.result as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(rows) || rows.length > ids.length) throw new Error('REMOTE_UNAVAILABLE');
  const requested = new Set(ids);
  return rows.map(row => {
    if (!requested.delete(row?.id) || !isPluginObserveTaskStatus(row.status)) throw new Error('REMOTE_UNAVAILABLE');
    return { id: row.id, status: row.status };
  });
}
