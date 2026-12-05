import { describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';
import type { SessionPrRef } from '@cindy/maker-shared';
import type { InvokeResultPayload } from '@cindy/device-link';
import { createGhostPageBridge } from '../../../shared/ghostPageBridge.js';
import { handlePluginObserveRequest } from '../../cindy-brain/pluginObserveSlot.js';
import { openPluginSession, openWorkbenchSession, readPluginSession, readPluginSessionStatuses, workbenchSessionPullRequests, workbenchSessionWorkspaceName } from '../pluginSessionNavigation.js';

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

// Local detail reads carry the stored JSON. Device Link projects the same Worker binding as an object.
it.each([undefined, 'remote'])('keeps an execution-device Worker out of plugin navigation on %s', async device => {
  const { ports, session, request } = fixture();
  const lead = { leadDeviceId: 'desktop', leadSessionId: 'lead', workerLabel: 'reviewer', releasedAt: 1 };
  Object.assign(session, { orcaRemoteLead: device ? lead : JSON.stringify(lead) });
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

// Unit: existing plugin navigation tests do not distinguish the Workbench's
// tab placement for an archived dispatch from a same-ID task on another device.
it('keeps Workbench dispatch placement scoped to the verified session and device', async () => {
  const { ports, session } = fixture();
  session.status = 'archived';
  const workbench = { ...ports, hasLocalDispatchRecord: vi.fn(async () => true) };
  await openWorkbenchSession(workbench, session.id, 'self', () => {});
  expect(ports.navigate).toHaveBeenLastCalledWith(session.id, 'local', 'dispatch');

  await openWorkbenchSession(workbench, session.id, 'remote', () => {});
  expect(ports.navigate).toHaveBeenLastCalledWith(session.id, 'remote', 'if-dispatched');
  expect(workbench.hasLocalDispatchRecord).toHaveBeenCalledTimes(1);

  ports.readRemote.mockResolvedValueOnce({
    ok: true, result: { ...session, createdBySession: { kind: 'session', sessionId: 'buddy', botId: 'bot' } },
  });
  await openWorkbenchSession(workbench, session.id, 'remote', () => {});
  expect(ports.navigate).toHaveBeenLastCalledWith(session.id, 'remote', 'dispatch',
    { kind: 'session', sessionId: 'buddy', botId: 'bot' });
});

// Unit: an owner switch during the legacy lookup must prevent navigation of
// the just-authorized session. The existing tests switch during the first read.
it('rechecks Workbench owner after looking up older dispatch records', async () => {
  const { ports, session } = fixture();
  let current = true;
  const workbench = { ...ports, hasLocalDispatchRecord: async () => {
    current = false;
    return true;
  } };
  await expect(openWorkbenchSession(workbench, session.id, 'self', () => {
    if (!current) throw new Error('PERMISSION_DENIED');
  })).rejects.toThrow('PERMISSION_DENIED');
  expect(ports.navigate).not.toHaveBeenCalled();
});


const prUrl = (number: number) => `https://github.com/test-org/sample/pull/${number}`;
const pr = (number: number, sessionId = 'session', url = prUrl(number)) =>
  ({ sessionId, url, associationSource: 'explicit' }) as SessionPrRef;
const follows = (number: number, status: Schedule['status'], targetSessionId = 'session') =>
  ({ targetSessionId, status, prTrigger: { url: prUrl(number), change: 'any' } }) as Schedule;

// Unit: existing Workbench metadata tests verify origin but do not join PR refs
// to schedules. A same-ID local schedule or a schedule bound to another task
// would report a false live status without the verified host and session checks.
it('describes PRs and their confirmed follow-up states from the target computer only', async () => {
  const { ports } = fixture();
  const target = await readPluginSession(ports, 'session', 'remote', () => {});
  const refs = vi.fn(async () => [pr(1), pr(2), pr(3), pr(4), pr(5, 'other'), pr(6, 'session', 'https://elsewhere.example/path')]);
  const schedules = vi.fn(async () => [
    follows(1, 'active'), follows(2, 'paused'), follows(3, 'expired'), follows(4, 'active', 'other'),
  ]);
  await expect(workbenchSessionPullRequests(target, refs, schedules)).resolves.toEqual([
    { url: prUrl(1), followUpStatus: 'active' },
    { url: prUrl(2), followUpStatus: 'paused' },
    { url: prUrl(3), followUpStatus: 'stopped' },
    { url: prUrl(4), followUpStatus: 'linked' },
  ]);
  expect(refs).toHaveBeenCalledExactlyOnceWith('remote', 'session', expect.any(Function));
  expect(schedules).toHaveBeenCalledExactlyOnceWith('remote', expect.any(Function));
});

// Unit: older peers can read PR refs while the scheduler read is unsupported.
// Keep the link and expose unknown, then fail closed if owner/transport changed.
it('preserves an observed link if schedule data is unavailable and rejects stale replies', async () => {
  const { ports } = fixture();
  const target = await readPluginSession(ports, 'session', 'remote', () => {});
  await expect(workbenchSessionPullRequests(target, async () => undefined, async () => [])).resolves.toBeUndefined();
  await expect(workbenchSessionPullRequests(target, async () => [pr(1)], async () => undefined))
    .resolves.toEqual([{ url: prUrl(1), followUpStatus: 'unknown' }]);
  await expect(workbenchSessionPullRequests(target, async () => [pr(1)], async () => {
    ports.closeEpoch.mockReturnValue(1);
    return [follows(1, 'active')];
  })).rejects.toThrow('REMOTE_UNAVAILABLE');
});

// Unit coverage for the observe/history contract and engineering-conventions §8.1.
// Navigation alone cannot show which computer supplied a status or which fields reached the plugin.
describe('session-status', () => {
  const channel = 'local-db:sessions:get-many';
  const localRow = { id: 'session', status: 'idle' as const };
  const remoteRow = { id: 'session', status: 'running' };
  const remoteReply = { ok: true, result: { sessions: [{ ...remoteRow, title: 'private', latestMessageExtract: 'preview' }] } } as const;
  const failure = (code: string) => ({ ok: false, error: expect.objectContaining({ code }) });

  function statusFixture() {
    const access = { observe: true, history: true, account: 'first' };
    const device = { deviceId: 'remote', platform: 'darwin', online: true, controlEnabled: true, remoteControlEnabled: true };
    const ports = {
      selfDeviceId: () => 'self',
      closeEpoch: vi.fn(() => 0),
      listDevices: vi.fn(async () => [device]),
      readLocal: vi.fn(async (_ids: string[]) => [localRow]),
      invoke: vi.fn<Parameters<typeof readPluginSessionStatuses>[0]['invoke']>().mockResolvedValue(remoteReply),
    };
    const send = (payload: unknown) => {
      const account = access.account;
      return handlePluginObserveRequest({
        projectTasks: async () => [],
        openTask: async () => {},
        sessionStatus: (ids, target, guard) => readPluginSessionStatuses(ports, ids, target, guard),
      }, payload, () => {
        if (!access.observe || access.account !== account) throw new Error('PERMISSION_DENIED');
      }, () => access.history);
    };
    const page = createGhostPageBridge({ ping: async () => ({ ok: true, id: 'plugin' }), send }).api;
    const request = (deviceId?: string, sessionIds: unknown = ['session']) => send({ kind: 'session-status', deviceId, sessionIds });
    return { access, device, ports, page, request };
  }

  it('reads the selected computer and returns only matched ids and sidebar statuses', async () => {
    const { ports, page } = statusFixture();
    const ids = ['session', ...Array.from({ length: 199 }, (_, i) => `missing-${i}`)];
    const read = page.observe.sessionStatus!;
    await expect(read({ sessionIds: ids })).resolves.toEqual({ sessions: [localRow] });
    expect(ports.readLocal).toHaveBeenCalledExactlyOnceWith(ids);
    await expect(read({ sessionIds: ['session'], deviceId: 'self' })).resolves.toEqual({ sessions: [localRow] });
    await expect(read({ deviceId: 'remote', sessionIds: ['session', 'missing', 'session'] })).resolves.toEqual({ sessions: [remoteRow] });
    expect(ports.invoke).toHaveBeenCalledExactlyOnceWith('remote', channel,
      [{ projection: 'sidebar-status', ids: ['session', 'missing'] }], { preSend: expect.any(Function), noResultCache: true });
  });

  it.each([
    ['empty batch', 'remote', []],
    ['201 ids before deduplication', 'remote', Array<string>(201).fill('session')],
    ['shared device', 'share:remote', ['session']],
    ['device-qualified session', 'remote', ['remote::session']],
  ] as const)('rejects a request with %s before lookup', async (_case, device, ids) => {
    const { ports, request } = statusFixture();
    await expect(request(device, ids)).resolves.toEqual(failure('INVALID_PARAMS'));
    expect(ports.readLocal).not.toHaveBeenCalled();
    expect(ports.listDevices).not.toHaveBeenCalled();
    expect(ports.invoke).not.toHaveBeenCalled();
  });

  it.each(['observe', 'history'] as const)('requires %s approval before reading', async approval => {
    const { access, ports, request } = statusFixture();
    access[approval] = false;
    await expect(request('remote')).resolves.toEqual(failure('PERMISSION_DENIED'));
    expect(ports.listDevices).not.toHaveBeenCalled();
    expect(ports.invoke).not.toHaveBeenCalled();
  });

  it('withholds ids if history is withdrawn while opening the background link', async () => {
    const { access, ports, request } = statusFixture();
    const send = vi.fn();
    ports.invoke.mockImplementationOnce(async (_target, _channel, _args, options) => {
      access.history = false;
      options?.preSend?.();
      send();
      return remoteReply;
    });
    await expect(request('remote')).resolves.toEqual(failure('PERMISSION_DENIED'));
    expect(send).not.toHaveBeenCalled();
  });

  it('discards local statuses if the account changes during the read', async () => {
    const { access, ports, request } = statusFixture();
    ports.readLocal.mockImplementationOnce(async () => {
      access.account = 'next';
      return [localRow];
    });
    await expect(request('local')).resolves.toEqual(failure('PERMISSION_DENIED'));
  });

  it.each([
    ['observe approval', 'PERMISSION_DENIED'],
    ['link epoch', 'REMOTE_UNAVAILABLE'],
  ] as const)('discards a remote reply after the %s changes', async (change, code) => {
    const { access, ports, request } = statusFixture();
    ports.invoke.mockImplementationOnce(async () => {
      if (change === 'observe approval') access.observe = false;
      else ports.closeEpoch.mockReturnValue(1);
      return remoteReply;
    });
    await expect(request('remote')).resolves.toEqual(failure(code));
  });

  it.each([
    ['online', 'REMOTE_UNAVAILABLE'],
    ['controlEnabled', 'PERMISSION_DENIED'],
    ['remoteControlEnabled', 'PERMISSION_DENIED'],
  ] as const)('stops before dispatch when the directory reports %s is false', async (flag, code) => {
    const { device, ports, request } = statusFixture();
    device[flag] = false;
    await expect(request('remote')).resolves.toEqual(failure(code));
    expect(ports.invoke).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: 'IPC_ERROR', message: '[INVALID_PARAMS] sessionIds must be an array of at most 32 ids' }, 'UNSUPPORTED_CAPABILITY'],
    [{ code: 'IPC_ERROR', message: '[INVALID_PARAMS] sessionIds must be an array' }, 'REMOTE_UNAVAILABLE'],
    [{ code: 'IPC_ERROR', message: `[NOT_FOUND] no local IPC handler for channel '${channel}'` }, 'UNSUPPORTED_CAPABILITY'],
    [{ code: 'IPC_ERROR', message: "[NOT_FOUND] no local IPC handler for channel 'local-db:sessions:get'" }, 'REMOTE_UNAVAILABLE'],
    [{ code: 'CHANNEL_NOT_ALLOWED', message: `channel '${channel}' not allowed remotely` }, 'UNSUPPORTED_CAPABILITY'],
    [{ code: 'CHANNEL_NOT_ALLOWED', message: `channel '${channel}' not allowed` }, 'PERMISSION_DENIED'],
    [new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required'), 'PERMISSION_DENIED'],
    [{ code: 'ACCESS_REVOKED', message: 'access revoked by target device' }, 'PERMISSION_DENIED'],
    // Device Link forwards the source status reader's account-switch error message in IPC_ERROR.
    [{ code: 'IPC_ERROR', message: 'PERMISSION_DENIED' }, 'PERMISSION_DENIED'],
    [new Error('[UNSUPPORTED_CAPABILITY] remote device does not support background links'), 'UNSUPPORTED_CAPABILITY'],
  ] as const)('maps %s to %s without retrying a preview read', async (error, code) => {
    const { ports, request } = statusFixture();
    if (error instanceof Error) ports.invoke.mockRejectedValueOnce(error);
    else ports.invoke.mockResolvedValueOnce({ ok: false, error });
    await expect(request('remote')).resolves.toEqual(failure(code));
    expect(ports.invoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['legacy preview array', [remoteRow]],
    ['unrequested id', { sessions: [remoteRow, { id: 'outside', status: 'idle' }] }],
    ['duplicate id', { sessions: [remoteRow, remoteRow] }],
    ['record status', { sessions: [remoteRow, { id: 'other', status: 'active' }] }],
  ] as const)('rejects the entire remote batch for a %s', async (_reason, result) => {
    const { ports, request } = statusFixture();
    ports.invoke.mockResolvedValueOnce({ ok: true, result });
    await expect(request('remote', ['session', 'other'])).resolves.toEqual(failure('REMOTE_UNAVAILABLE'));
  });
});
