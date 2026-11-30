/**
 * 测试价值
 * - 生产入口与可观察结果:resolveWorkspaceWebForSession（`ghosts:workspace-web:resolve` IPC 主体）；
 *   可观察的是传给插件 worker 的 workdir 及返回页中的 guestKey / url。
 * - Bug / 规则依据:protocol-compatibility/plugin-workspace-web；伙伴主对话应优先打开插件的伙伴入口；此前所有无工作空间的
 *   本机对话/项目草稿返回 workspaceId=null 后右栏误报「此对话没有关联的工作区」，且多对话无法保持各自页面。
 * - 现有覆盖缺口:既有测试只校验伙伴主对话，未覆盖无目录对话、非工作空间目录与本机项目草稿及未知会话边界。
 * - 最小失败输入:本机伙伴主对话与无工作空间普通本机对话分别调用 resolveWorkspaceWebForSession。
 * - tier:unit(node，注入内存依赖桩，无真实 DB/子进程)。
 */

import { describe, expect, it, vi } from 'vitest';

import { LOCAL_PROJECT_DRAFT_SIDEBAR_PREFIX } from '../../../shared/ghostWorkspaceWeb';
import { resolveWorkspaceWebForSession, type WorkspaceWebResolveDeps } from '../workspaceWebResolve';

const ORIGIN = 'http://127.0.0.1:4458';
const home = { workspaceId: null, path: '/?catalog=1', companionPath: '/development-workbench?embed=cindy' };

function makeDeps(overrides: Partial<WorkspaceWebResolveDeps> = {}): WorkspaceWebResolveDeps {
  return {
    getSessionFsSnapshot: vi.fn(async () => ({
      workingDir: '/Users/chenjun/bots/cindy/workspace',
      remoteHostId: null,
    })),
    getCanonicalBotIdForSession: vi.fn(async () => null),
    isGhostDisabledForWorkdir: vi.fn(() => false),
    isCurrent: vi.fn(() => true),
    resolveViaWorker: vi.fn(async (workdir: string | null) =>
      workdir === '/Users/chenjun/projects/demo'
        ? { ok: true, result: { workspaceId: 'ws-demo', path: '/workspaces/ws-demo/tasks' } }
        : { ok: true, result: home },
    ),
    ...overrides,
  };
}

describe('resolveWorkspaceWebForSession', () => {
  it('opens the plugin’s companion page with per-bot guestKey for canonical companion chats', async () => {
    const resolveViaWorker = vi.fn(async () => ({
      ok: true,
      result: home,
    }));
    const getCanonicalBotIdForSession = vi.fn(async (sessionId: string) =>
      sessionId === 's-cindy' ? 'cindy-default' : sessionId === 's-helper' ? 'helper-bot' : null,
    );
    const deps = makeDeps({
      getSessionFsSnapshot: vi.fn(async () => ({
        // Even if the companion folder happens to sit near a registered path, canonical chats open home.
        workingDir: '/Users/chenjun/projects/demo',
        remoteHostId: null,
      })),
      getCanonicalBotIdForSession,
      resolveViaWorker,
    });

    const first = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-cindy', deps);
    const second = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-helper', deps);

    expect(resolveViaWorker).toHaveBeenNthCalledWith(1, null);
    expect(resolveViaWorker).toHaveBeenNthCalledWith(2, null);
    expect(first).toEqual({
      workspaceId: null,
      url: `${ORIGIN}/development-workbench?embed=cindy`,
      guestKey: 'bot:cindy-default',
    });
    expect(second).toEqual({
      workspaceId: null,
      url: `${ORIGIN}/development-workbench?embed=cindy`,
      guestKey: 'bot:helper-bot',
    });
  });

  it('uses the default for legacy workers and rejects a cross-origin companion path', async () => {
    const deps = makeDeps({
      getCanonicalBotIdForSession: vi.fn(async () => 'companion'),
      resolveViaWorker: vi.fn()
        .mockResolvedValueOnce({ ok: true, result: { workspaceId: null, path: '/home' } })
        .mockResolvedValueOnce({ ok: true, result: { ...home, companionPath: '//other.invalid/' } }),
    });
    expect(await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-companion', deps)).toEqual({
      workspaceId: null, url: ORIGIN + '/home', guestKey: 'bot:companion',
    });
    expect(await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-companion', deps)).toBeNull();
  });

  it('passes real workingDir without guestKey for ordinary sessions and drafts matching a Buildr workspace', async () => {
    const deps = makeDeps({
      getSessionFsSnapshot: vi.fn(async () => ({
        workingDir: '/Users/chenjun/projects/demo',
        remoteHostId: null,
      })),
      getCanonicalBotIdForSession: vi.fn(async () => null),
    });

    const sessionPage = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-delegated', deps);
    expect(deps.resolveViaWorker).toHaveBeenNthCalledWith(1, '/Users/chenjun/projects/demo');
    expect(sessionPage).toEqual({
      workspaceId: 'ws-demo',
      url: `${ORIGIN}/workspaces/ws-demo/tasks`,
    });

    const draftSessionId = `${LOCAL_PROJECT_DRAFT_SIDEBAR_PREFIX}/Users/chenjun/projects/demo`;
    const draftPage = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, draftSessionId, deps);
    expect(deps.resolveViaWorker).toHaveBeenNthCalledWith(2, '/Users/chenjun/projects/demo');
    expect(draftPage).toEqual({
      workspaceId: 'ws-demo',
      url: `${ORIGIN}/workspaces/ws-demo/tasks`,
    });
  });

  it('opens workspace home with per-session guestKey for local dialogues, non-Buildr folders and plain drafts', async () => {
    const deps = makeDeps({
      getSessionFsSnapshot: vi.fn(async (sessionId: string) =>
        sessionId === 's-dialogue'
          ? { workingDir: null, remoteHostId: null }
          : { workingDir: '/Users/chenjun/Documents/notes', remoteHostId: null },
      ),
    });

    const dialoguePage = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-dialogue', deps);
    expect(deps.resolveViaWorker).toHaveBeenNthCalledWith(1, null);
    expect(dialoguePage).toEqual({
      workspaceId: null,
      url: `${ORIGIN}/?catalog=1`,
      guestKey: 'session:s-dialogue',
    });

    const plainFolderPage = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-notes', deps);
    expect(deps.resolveViaWorker).toHaveBeenNthCalledWith(2, '/Users/chenjun/Documents/notes');
    expect(plainFolderPage).toEqual({
      workspaceId: null,
      url: `${ORIGIN}/?catalog=1`,
      guestKey: 'session:s-notes',
    });

    const plainDraftId = `${LOCAL_PROJECT_DRAFT_SIDEBAR_PREFIX}/Users/chenjun/Documents/notes`;
    const plainDraftPage = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, plainDraftId, deps);
    expect(deps.resolveViaWorker).toHaveBeenNthCalledWith(3, '/Users/chenjun/Documents/notes');
    expect(plainDraftPage).toEqual({
      workspaceId: null,
      url: `${ORIGIN}/?catalog=1`,
      guestKey: `session:${plainDraftId}`,
    });
  });

  it('fails closed without guestKey when plugin is disabled, session is remote/unknown/null, or scope changed', async () => {
    const disabledBotDeps = makeDeps({
      getCanonicalBotIdForSession: vi.fn(async () => 'cindy-default'),
      isGhostDisabledForWorkdir: vi.fn(() => true),
    });
    const disabledBot = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-cindy', disabledBotDeps);
    expect(disabledBotDeps.resolveViaWorker).toHaveBeenCalledWith(null);
    expect(disabledBot).toEqual({ workspaceId: null, url: `${ORIGIN}/?catalog=1` });

    const disabledPlainDeps = makeDeps({
      getSessionFsSnapshot: vi.fn(async () => ({
        workingDir: '/Users/chenjun/Documents/notes',
        remoteHostId: null,
      })),
      isGhostDisabledForWorkdir: vi.fn(() => true),
    });
    const disabledPlain = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-notes', disabledPlainDeps);
    expect(disabledPlainDeps.resolveViaWorker).toHaveBeenCalledWith(null);
    expect(disabledPlain).toEqual({ workspaceId: null, url: `${ORIGIN}/?catalog=1` });

    const remoteDeps = makeDeps({
      getSessionFsSnapshot: vi.fn(async () => ({
        workingDir: '/remote/repo',
        remoteHostId: 'ssh-box',
      })),
      getCanonicalBotIdForSession: vi.fn(async () => 'cindy-default'),
    });
    const remote = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-ssh', remoteDeps);
    expect(remoteDeps.resolveViaWorker).toHaveBeenCalledWith(null);
    expect(remote).toEqual({ workspaceId: null, url: `${ORIGIN}/?catalog=1` });

    const unknownSessionDeps = makeDeps({
      getSessionFsSnapshot: vi.fn(async () => null),
    });
    const unknown = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-missing', unknownSessionDeps);
    expect(unknownSessionDeps.resolveViaWorker).toHaveBeenCalledWith(null);
    expect(unknown).toEqual({ workspaceId: null, url: `${ORIGIN}/?catalog=1` });

    const mainDeps = makeDeps();
    const mainHome = await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, null, mainDeps);
    expect(mainDeps.resolveViaWorker).toHaveBeenCalledWith(null);
    expect(mainHome).toEqual({ workspaceId: null, url: `${ORIGIN}/?catalog=1` });

    let current = true;
    const staleDeps = makeDeps({
      getCanonicalBotIdForSession: vi.fn(async () => 'cindy-default'),
      isCurrent: () => current,
      resolveViaWorker: vi.fn(async () => {
        current = false;
        return { ok: true, result: home };
      }),
    });
    expect(await resolveWorkspaceWebForSession('buildr-workspace', ORIGIN, 's-cindy', staleDeps)).toBeNull();
  });
});
