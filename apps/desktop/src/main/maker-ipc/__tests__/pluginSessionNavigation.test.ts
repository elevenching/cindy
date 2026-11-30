import { expect, it, vi } from 'vitest';
import type { InvokeResultPayload } from '@cindy/device-link';
import { handlePluginObserveRequest } from '../../cindy-brain/pluginObserveSlot.js';
import { openPluginSession, readPluginSession, workbenchSessionWorkspaceName } from '../pluginSessionNavigation.js';

function fixture() {
  const session = { id: 'session', status: 'active', hiddenAt: null as string | null };
  const ports = {
    selfDeviceId: () => 'self',
    readLocal: vi.fn(async () => session),
    readRemote: vi.fn(async (): Promise<InvokeResultPayload> => ({ ok: true, result: session })),
    closeEpoch: vi.fn(() => 0),
    navigate: vi.fn(),
  };
  const hasHistory = vi.fn(() => true);
  const request = (deviceId?: string) => handlePluginObserveRequest({
    projectTasks: async () => [],
    openTask: async () => {},
    openSession: (id, device, guard) => openPluginSession(ports, id, device, guard),
  }, { kind: 'open-session', sessionId: 'session', deviceId }, () => {}, hasHistory);
  return { ports, session, hasHistory, request };
}

it('routes identical session ids to the explicitly selected computer', async () => {
  const { ports, request } = fixture();
  await expect(request('remote')).resolves.toMatchObject({ ok: true, data: { opened: true } });
  expect(ports.readLocal).not.toHaveBeenCalled();
  expect(ports.navigate).toHaveBeenCalledWith('session', 'remote');
  await request('self');
  expect(ports.navigate).toHaveBeenLastCalledWith('session', 'local');
});

it('requires history approval before reading and rechecks it before navigating', async () => {
  const { ports, session, request, hasHistory } = fixture();
  hasHistory.mockReturnValue(false);
  await expect(request('remote')).resolves.toMatchObject({ error: { code: 'PERMISSION_DENIED' } });
  expect(ports.readRemote).not.toHaveBeenCalled();
  hasHistory.mockReturnValue(true);
  ports.readRemote.mockImplementationOnce(async () => {
    hasHistory.mockReturnValue(false);
    return { ok: true, result: session };
  });
  await expect(request('remote')).resolves.toMatchObject({ error: { code: 'PERMISSION_DENIED' } });
  expect(ports.navigate).not.toHaveBeenCalled();
});

// The workbench used to show only the association title. Exercise the scoped
// reader and projection with the same ID on two devices, explicit membership
// distinct from workdir, and an unscoped dialogue. Tier: unit.
it('uses the verified session placement and owning device alias without opening a session', async () => {
  const { ports, session } = fixture();
  ports.readLocal.mockResolvedValueOnce(Object.assign({}, session, {
    projectDir: '/workspace/buildr', workingDir: '/unrelated/checkout', workspaceKind: 'project',
  }));
  ports.readRemote.mockResolvedValueOnce({ ok: true, result: Object.assign({}, session, {
    projectDir: '/workspace/cindy', workingDir: '/unrelated/checkout', workspaceKind: 'project',
  }) });
  const readAliases = vi.fn(async (device: string | undefined) => ({
    platform: 'darwin',
    aliases: device
      ? [{ projectKey: 'local:/workspace/cindy', alias: 'Cindy 研发' }]
      : [{ projectKey: 'local:/workspace/buildr', alias: 'Buildr 自举' }],
  }));
  const local = await readPluginSession(ports, 'session', 'local', () => {});
  const remote = await readPluginSession(ports, 'session', 'remote', () => {});
  await expect(workbenchSessionWorkspaceName(local, readAliases)).resolves.toBe('Buildr 自举');
  await expect(workbenchSessionWorkspaceName(remote, readAliases)).resolves.toBe('Cindy 研发');

  ports.readLocal.mockResolvedValueOnce(Object.assign({}, session, {
    projectDir: null, workingDir: '/workspace/buildr', workspaceKind: 'dialogue',
  }));
  const unassigned = await readPluginSession(ports, 'session', 'local', () => {});
  await expect(workbenchSessionWorkspaceName(unassigned, readAliases)).resolves.toBeNull();
  expect(readAliases.mock.calls).toEqual([[undefined, expect.any(Function)], ['remote', expect.any(Function)]]);
  expect(ports.navigate).not.toHaveBeenCalled();
});

// An alias can arrive after a link closes even when the session read succeeded.
// Its name must not reach the caller. Tier: unit, one session and one late reply.
it('does not return a workspace name across a connection change', async () => {
  const { ports, session } = fixture();
  ports.readRemote.mockResolvedValueOnce({ ok: true, result: Object.assign({}, session, {
    projectDir: '/workspace/cindy', workspaceKind: 'project',
  }) });
  const remote = await readPluginSession(ports, 'session', 'remote', () => {});
  await expect(workbenchSessionWorkspaceName(remote, async () => {
    ports.closeEpoch.mockReturnValue(1);
    return { platform: 'darwin', aliases: [{ projectKey: 'local:/workspace/cindy', alias: 'Cindy 研发' }] };
  })).rejects.toThrow('REMOTE_UNAVAILABLE');
});

it('ignores a remote reply after the link closes', async () => {
  const { ports, session, request } = fixture();
  ports.readRemote.mockImplementationOnce(async () => {
    ports.closeEpoch.mockReturnValue(1);
    return { ok: true, result: session };
  });
  await expect(request('remote')).resolves.toMatchObject({ error: { code: 'REMOTE_UNAVAILABLE' } });
  expect(ports.navigate).not.toHaveBeenCalled();
});

it.each([undefined, 'remote'])('rejects hidden active sessions on %s', async (device) => {
  const { ports, session, request } = fixture();
  session.hiddenAt = '2026-11-20T00:00:00Z';
  await expect(request(device)).resolves.toMatchObject({ error: { code: 'TARGET_UNAVAILABLE' } });
  expect(ports.navigate).not.toHaveBeenCalled();
});

it('distinguishes a missing remote session from an unavailable connection', async () => {
  const { ports, request } = fixture();
  ports.readRemote.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: '[NOT_FOUND] Session 不存在' } });
  await expect(request('remote')).resolves.toMatchObject({ error: { code: 'TARGET_UNAVAILABLE' } });
  ports.readRemote.mockResolvedValueOnce({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'Offline' } });
  await expect(request('remote')).resolves.toMatchObject({ error: { code: 'REMOTE_UNAVAILABLE' } });
  expect(ports.navigate).not.toHaveBeenCalled();
});
