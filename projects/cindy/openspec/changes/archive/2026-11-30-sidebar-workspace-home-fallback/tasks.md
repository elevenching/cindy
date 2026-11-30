## 1. 共享契约与主进程会话分流

- [x] 1.1 在 `ghostWorkspaceWeb` 扩展 `guestKey` 及伙伴（`bot:<botId>`）隔离键辅助函数
- [x] 1.2 在 `ghostWorkspaceWeb` 增加无工作空间本机会话（`session:<sessionId>`）隔离键辅助函数
- [x] 1.3 提取 `workspaceWebResolve` 并支持本机伙伴主对话打开首页与防禁用/远程越权校验
- [x] 1.4 扩展 `resolveWorkspaceWebForSession` 使所有合规无工作空间本机对话/项目草稿返回首页及 `session:<sessionId>` `guestKey`，同时保持禁用目录、远程会话与未知会话 fail-closed

## 2. 右栏容器隔离与生命周期回收

- [x] 2.1 在 `useRetainedBrowserTabHosts` 与 `RightSidebarShell` 维护打开中的工作空间插件页签集合 `retainedWorkspaceTabIds`
- [x] 2.2 更新 `plugin-view` 透传 `tabId`、`retainedWorkspaceTabIds` 与伙伴 `directoryKey` 规则
- [x] 2.3 重构 `GhostWorkspaceWebBody` 的 `dirResolutions` 仅用于已登记工作空间，保证同非工作空间目录下多会话独立实例、跨切换保留导航并在关闭页签时清理回收

## 3. 文档、规范与验证交付

- [x] 3.1 更新 `plugin-workspace-web.md` 与 `plugin-main-view.md` 约定文档
- [x] 3.2 补充并更新共享层、主进程解析、右栏与 Webview 容器单元测试
- [x] 3.3 通过单元测试、`pnpm --filter desktop typecheck`、`pnpm check:test-hygiene`、`pnpm check:dev-docs` 与 OpenSpec 严格校验并完成收敛归档
