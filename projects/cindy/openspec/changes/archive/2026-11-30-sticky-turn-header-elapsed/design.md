## Context

`MessageStream` 使用 `MessageViewport` + `MessageViewportGeometry` 测量滚动容器内部直接子节点的实测高度与间距，若在虚拟化列表 `itemsRef` 内部直接使用 `position: sticky`，会导致几何索引与锚点补偿错位；此外，`RunningStatusBar` 已经通过 `useTurnElapsed` 从主进程订阅权威回合耗时，若把每秒计时直接挂进 `MessageStream` 根状态，会触发整条消息流与 Markdown 正文每秒重渲染。

## Goals / Non-Goals

- Goals：
  - 在每个有效普通任务回合的用户气泡下方安静展示「执行器 · 模型 + `HH:MM:SS` 总耗时」，运行中实时跳动、完成后保留且支持历史回溯（含 ACP）。
  - 当前执行回合用户指令滚出视口顶边时，顶部平滑锁定展示当前用户指令与执行状态行。
  - 保持零整页重渲染、零阴影重装饰，并兼容 Light / Dark 双模式与壁纸主题。
- Non-Goals：
  - 不改动右下角 `RunningStatusBar` 计时行为、伙伴私聊、群聊、移动端、`apps/host` 与 SQLite schema。

## Decisions

1. **兄弟浮层吸顶架构**：保留流内 `turn_status` 普通行参与 `MessageViewportGeometry` 正常测量；将 `StickyTurnHeader` 渲染为滚动容器外部、同级根盒顶部的绝对定位浮层（`absolute inset-x-0 top-0 z-raised`），由 `useStickyTurnHeaderVisibility` 基于 `scrollRef` 与 `[data-user-msg-id]` / `visibleStartIdx` 判定是否显示，并与内置宽度 `--cindy-message-width` 对齐；启用时在同回合已置顶期间抑制右上角重复的 `PrevMessageJumpChip`。
2. **外部订阅隔离每秒跳动**：新增 `ActiveTurnClockProvider` 与 `useSyncExternalStore` 外部状态源，仅挂载轻量的 `ActiveTurnClockDriver` 叶节点调用 `useTurnElapsed` 并在主进程值未就绪或非持久化环境时用 1s 定时器兜底，只在 `<TurnElapsedValue />` 叶子节点触发秒级重渲染；回合结束或切换任务时分别冻结各自回合的最终耗时或清空会话快照。
3. **跨引擎模型与历史时长解析**：通过 `ChatMessage.executionModel`、`assistant` 持久化模型及会话路由推演每回合真实执行器与模型显示名；总耗时优先读取服务端实时/完成 `turnElapsedMs`、持久化 `turnDurationMs`（CC/Codex/Pi），对不落库总耗时的 ACP 历史回合回退至 `max(renderItemEndMs) - turnStartMs`。

## Risks / Trade-offs

- 吸顶长指令展开时采用 `max-h-[35vh] overflow-y-auto`，避免极长提示词占满小窗高度遮挡正文；外层背景使用 `pointer-events-none`，仅气泡与状态交互区承接指针，确保非气泡区域仍可顺畅滚动下层消息流。
