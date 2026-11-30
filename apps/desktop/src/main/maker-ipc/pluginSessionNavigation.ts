import type { InvokeResultPayload } from '@cindy/device-link';
import { type HostProjectAliasesSnapshot, projectAliasesForSessionList } from '@cindy/maker-shared/project-alias-sync';
import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';
import { extractIpcError } from '../../shared/ipcError.js';

export interface SessionLookupPorts {
  selfDeviceId(): string | null;
  readLocal(sessionId: string): Promise<unknown>;
  readRemote(deviceId: string, sessionId: string, assertCurrent: () => void): Promise<InvokeResultPayload>;
  closeEpoch(deviceId: string): number;
}

/** Read exactly the requested owner/session pair under the same checks as native navigation. */
export async function readPluginSession(
  ports: SessionLookupPorts,
  sessionId: string,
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
    id?: unknown; status?: unknown; hiddenAt?: unknown; orcaRole?: unknown; source?: unknown; companion?: unknown;
    workspaceKind?: unknown; projectDir?: unknown; workingDir?: unknown; remoteHostId?: unknown;
  } | null;
  if (row?.id !== sessionId || (row.status !== 'active' && row.status !== 'archived')
    || row.hiddenAt != null || row.orcaRole === 'worker' || row.source === 'bot' || row.source === 'review' || row.companion) {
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
