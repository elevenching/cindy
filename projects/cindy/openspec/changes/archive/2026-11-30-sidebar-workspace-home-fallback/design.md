## Context

左栏 Buildr 主入口始终以 `sessionId = null` 解析插件，插件返回的 `{ workspaceId: null, path: '/?catalog=1...' }` 首页由 `workspaceWebGuestKey(page, 'main')` 生成访客键并正常加载。而在右栏 `mode = 'sidebar'` 下，此前只有 `workspaceId !== null` 时 `workspaceWebGuestKey` 才返回非空键；一旦 `workspaceId === null`，右栏一律渲染 `workspaceWeb.noWorkspace` 提示。

## Goals / Non-Goals

**Goals:**
- 所有通过本机校验且未禁用该插件的非工作空间本机对话（普通对话、无目录会话、未登记为 Buildr 工作空间的本机目录会话/项目草稿）与本机伙伴主对话（Canonical Bot），在右栏打开 Buildr 时均打开工作空间首页。
- 伙伴主对话按 `bot:<botId>`、其余无关联工作空间的本机对话/草稿按 `session:<sessionId>` 隔离各自的 `<webview>` 实例，互切时保留导航状态，关页签后释放并在重开时回到首页。
- 保持已登记工作空间的多会话共享、工作目录缓存复用（含项目草稿发送转为新会话时不重复请求解析）以及禁用目录/远程/未知会话的 fail-closed 边界。

**Non-Goals:**
- 不改动 Buildr 插件仓库或协议版本；不开放 Device Link / SSH 远程会话访问本机 Buildr 网页。
- 不新增数据库表结构或迁移，不新增用户可见文案 key。

## Decisions

1. **Host 侧 `guestKey` 前缀隔离**
   - 在 `shared/ghostWorkspaceWeb.ts` 定义 `ghostWorkspaceWebBotGuestKey(botId)`（`bot:${botId}`）与 `ghostWorkspaceWebSessionGuestKey(sessionId)`（`session:${sessionId}`），两者均包含冒号，不会与合法 `workspaceId`（`/^[A-Za-z0-9._-]{1,128}$/`）或 `main` 模式首页 URL 冲突。
2. **主进程分流与 Fail-Closed**
   - `resolveWorkspaceWebForSession` 查询 `getSessionFsSnapshot` 与 `getCanonicalBotIdForSession`：
     - 本机伙伴主对话（非远程且目录未禁用）向插件传入 `workdir: null` 并附带 `guestKey: 'bot:<botId>'`。
     - 其余可确认属于本机的会话或本机项目草稿（非远程、目录未禁用且非未知会话），向插件传入真实本机 `workdir`：若匹配工作空间则返回共享页（无 `guestKey`）；若 `workspaceId === null`，则附带 `guestKey: 'session:<sessionId>'`。
     - SSH 远程、禁用目录或不存在的会话保持无 `guestKey`，由右栏呈现 `workspaceWeb.noWorkspace`。
3. **渲染层共享工作空间缓存与非工作空间隔离**
   - `useRetainedBrowserTabHosts` 按 `workspaceHostId` 记录所有在宿主窗口打开的右栏 Buildr `tabId`（`retainedWorkspaceTabIds`），避免切走或关掉单个页签时意外销毁其他会话的独立 `<webview>`。
   - `GhostWorkspaceWebBody` 仅在解析结果确实为已登记工作空间（`page.workspaceId !== null && !page.guestKey`）时写入 `dirResolutions`，并以 `settledRef` 避免同一工作空间草稿切正式会话时重复 IPC；未关联工作空间的同目录多会话（如同一普通文件夹下的两个会话）不共享 `dirResolutions`，始终各自独立解析与挂载 `<webview>`。
