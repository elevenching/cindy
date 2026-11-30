## Why

此前只有当会话工作目录能够匹配到已登记的 Buildr 工作空间时，右栏 Buildr 页签才会加载网页；本机伙伴主对话（各自工作在私人目录）以及普通无目录对话、未登记为 Buildr 工作空间的本机目录会话或本机项目草稿，打开右栏 Buildr 时都会显示「此对话没有关联的工作区。」，与左栏可直接进入 Buildr 首页的体验割裂。

## What Changes

- 将「无工作空间即回退到 Buildr 首页并按宿主分配的 `guestKey` 隔离网页实例」扩展到所有合规本机对话与本机项目草稿（含伙伴主对话的 `bot:<botId>` 与普通对话/非工作空间本机目录会话/本机草稿的 `session:<sessionId>`）。
- 同一个已登记 Buildr 工作空间仍保持跨会话、worktree 与本机项目草稿共享同一个网页实例；同一非工作空间本机目录中的多个会话不再通过目录键复用解析缓存或串用同一个网页实例。
- 按打开该独立网页的右栏页签生命周期清理对应的 `<webview>` 实例：关闭某伙伴或非工作空间会话的 Buildr 页签时释放对应实例（重开回到首页），同时保留其他已打开伙伴或会话的页面与导航状态。
- 严格保留 fail-closed 安全边界：SSH 远程会话、Device Link 远程会话、未知/已删除会话，以及显式禁用了该插件的目录不分配 `guestKey`，仍保持无法关联/不可用状态。

## Capabilities

### Modified Capabilities

- `workspace-plugin-page`：补充本机未关联工作空间（含伙伴主对话、普通对话、非工作空间目录与本机草稿）打开 Buildr 首页及独立实例隔离与页签回收规范，明确远程与禁用目录仍不可关联。

## Impact

Cindy 桌面共享契约 `ghostWorkspaceWeb`、主进程工作空间解析与会话快照查询、右栏多页签宿主持久化、`GhostWorkspaceWebBody` 容器、`plugin-view` 页签以及插件开发规范文档。[任务说明](@task/buildr-sidebar-home-fallback)
