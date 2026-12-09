## Context

参见 `proposal.md` 与现行主规范 [agent-bot-full-duplex](../../specs/agent-bot-full-duplex/spec.md)。此前 `AgentBotActivityProcess.tsx` 在有活动线程 `activity.sessionId` 时挂载 `CCAgentSessionView`，但未传入 `botIdentity`，且设置了 `activityProcess` 导致 `CCAgentSessionView`：
1. 走普通任务消息分支而缺少伙伴头像与 Cindy Bot 过程分组；
2. 隐藏 `<ChatInput>` 并渲染普通任务底栏（触发 `dialogueLabel` `slice(0, 8)` 显示 `对话 workspac`）；
3. 仅在底部挂了一行 `补充到此活动` 按钮跳转回主聊发送，无法在活动单元页内直接携带附件、引用回复或切换模型/思考力度。

## Goals / Non-Goals

**Goals:**
- 在右侧活动单元页完整复用 Cindy Bot 对话视图（伙伴头像、用时/过程折叠块、完整底部 `<ChatInput>` 含附件/模型与思考力度切换/引用/语音、无编程底栏截断）。
- 完整保留活动单元全部专属能力：顶部标题与实时更新、关联执行会话列表与工作台跳转、仅归档/恢复、收尾/继续收尾与收尾进展、直接补充（未归档可直接在本页发补充，无线程历史活动保留跳转补充）以及已归档严格只读保护。
- 零侵入主聊与独立 Cindy Bot 既有逻辑，不改动并行任务正在修改的 `botConversationPresentation.ts`。

**Non-Goals:**
- 不改变后端 Agent Bot 判别、派发、检查点或收尾协议。
- 不修改主聊多活动时间线、不修改独立 Cindy Bot 私聊/话题体验。
- 不调整 `botConversationPresentation.ts`。

## Decisions

1. **以普通伙伴身份（不设 `canonicalChat` / `workMode: 'agent-duplex'`）挂载 `CCAgentSessionView`**
   - 理由：`CCAgentSessionView` 当收到普通伙伴 `botIdentity`（不含 `canonicalChat: true` 与 `workMode: 'agent-duplex'`）时，自动启用 `simplifiedBotConversation`、`assistantAvatar`、`botProcessItems` 折叠过程块与完整 `<ModelSelector>`（含模型与思考力度切换），并隐藏编码任务底部状态栏；同时避免开启仅属于主聊的 `agentBotTimeline` 与 `<AgentBotModelControl>`。
2. **用 `activityTranscript.supplement` 与 `draftKeyProp` 承接活动页直发补充**
   - `activityDraftKey = sessionComposerDraftKey(activity.sessionId, null)` 与主聊草稿隔离，防止引用草稿串扰。
   - `CCAgentSessionView` 的 `handleSend` 在 `activityProcess && activitySupplementActive` 时直接调用 `window.electronAPI.maker.input.sendParallelBuddy(rootSessionId, { clientId, text, activityRootId, replyToClientId, files })`，附带附件烧录与去重键，失败时保留草稿。
   - 传 `duplexInbox={Boolean(duplexBot || activitySupplementActive)}` 让未归档活动输入框始终可直接发送补充（不被执行线程运行态切为 stop/queue 菜单误导），同时保持 `modelControl` 仅在 `duplexBot` 时挂载从而完整保留 `<ModelSelector>`。
   - 当 `activity.canSupplement === false`（例如已归档）时传 `readOnly={true}` 与 `supplement.canSupplement = false`，彻底隐藏 `<ChatInput>`、禁用引用操作并清理残留引用草稿，保持绝对只读。
3. **`mergeAgentBotActivityMessages` 合并线程过程行与确定性平局序**
   - 合并线程会话的 `thinking`、`tool_use`、`tool_result`、`ask_user`、`plan_review`、`error`、`auto-resume`、`context-rebuild`、`input-handoff` 与系统卡片；排除线程内原始 `user` 提示封包、普通 `assistant` 回复正文、旧 `agent-bot-activity-review:` 行与检查点 `update_plan` 卡。
   - 同毫秒时间戳下按 `user (0) -> 线程过程行 (1) -> 已发布 assistant (2) -> 交互/错误 (3)` 并保留原数组顺序，确保过程折叠块永远位于对应回答之前、用户消息之后。
4. **修复 `dialogueLabel` 目录名无条件截取 8 字符问题**
   - 仅当目录末级名称符合 UUID 或长十六进制标识模式时截取前 8 位，否则保留完整目录名交由 CSS `truncate` 处理，消除 `对话 workspac` 截断瑕疵。

## Risks / Trade-offs

- **[活动线程尚未创建（`activity.sessionId === null`）的历史活动]** → 降级使用 `<MessageStream>` 并补传 `simplifiedBotConversation` 与 `assistantAvatar`，保留底部「补充到此活动」入口跳转到主聊，不丢失历史兼容。
- **[独立侧栏窗口缺少外层路由与 Worktree 上下文]** → 在 `DmThreadTabBody.tsx` 中与 `PrivateTopicBody` 一致地对 `isSidebarWindow()` 包裹 `MemoryRouter` 与 `UnavailableWorktreeProvider`。
