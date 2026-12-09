## Why

此前 Agent Bot 右侧活动单元页虽然已挂载对应活动线程会话，但以 `hideRuntimeControls` 和 `agentBotTimeline` 的只读精简模式渲染，且隐藏了底部完整输入框，导致活动单元页面缺少伙伴头像、可折叠的用时/过程块、完整底部输入框（附件、引用回复、模型与思考力度切换、语音输入），并暴露出底栏 `对话 workspac` 的硬截断瑕疵，交互体感与主聊及独立 Cindy Bot 脱节。按用户授权的方案二，右侧活动单元页面直接复用 Cindy Bot 完整对话视图与交互体验，同时完整保留活动单元全部专属能力。

## What Changes

- **活动消息流与工作过程合并（`agentBotActivityMessages.ts`）**：将活动线程会话中的 `thinking`、`tool_use`、`tool_result`、系统提示卡与 `ask_user` / `plan_review` / `error` 合并入活动对话流（过滤历史 `agent-bot-activity-review:` 与内部检查点 `update_plan` 工具卡，并以稳定时间戳平局序保序），使活动页渲染出与 Cindy Bot 一致的「用时 ...」折叠过程块与实时工作预览。
- **复用 Cindy Bot 完整对话视图与直发补充入口（`CCAgentSessionView.tsx`）**：为活动单元放开 `botIdentity`（保留普通伙伴身份、不传 `canonicalChat`/`workMode`）、直发补充路径（`activityTranscript.supplement` 调用 `sendParallelBuddy(rootSessionId, { activityRootId, replyToClientId, files })`）、`usePendingBotReplyQuote` 独立草稿作用域、完整 `<ChatInput>`（附件、引用预览与解绑、`<ModelSelector>` 模型与思考力度切换、语音输入、占位符 `补充到此活动`），同时严格守卫已归档活动只读不可输入与不可引用；同步修复 `workingDirLabel` 对 `dialogueLabel` 非标识目录名盲截 8 字符导致的 `对话 workspac` 截断问题。
- **活动单元页头部与降级兼容（`AgentBotActivityProcess.tsx`、`DmThreadTabBody.tsx`）**：保留顶部标题及动态同步、查看关联执行会话弹窗（含工作台与任务跳转）、仅归档/恢复活动、收尾/继续收尾与收尾进展，去除有线程会话时的冗余底部「补充到此活动」条（历史无线程会话仍保留该入口与 Cindy Bot 风格气泡头像），并在独立侧栏窗口为活动单元补齐路由与工作树上下文包裹。

## Capabilities

### Modified Capabilities
- `agent-bot-full-duplex`: 更新「桌面三栏查看 Agent Bot 活动」与「明确向指定活动追加」，明确活动单元页复用 Cindy Bot 完整对话视图与交互体验（头像、过程折叠块、完整输入栏含附件/模型与思考力度切换、清晰底栏），在活动页保留标题、执行会话、归档/恢复、收尾及直接补充能力，并继续执行已归档活动的严格只读与禁止补充保护。

## Impact

- 桌面渲染层活动视图与消息归并：`apps/desktop/src/renderer/features/bots/AgentBotActivityProcess.tsx`、`apps/desktop/src/renderer/features/bots/agentBotActivityMessages.ts`、`apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx`、`apps/desktop/src/renderer/features/right-sidebar/plugins/dm-thread/DmThreadTabBody.tsx`
- 对应单元与组件测试：`apps/desktop/src/renderer/features/bots/__tests__/AgentBotActivityProcess.test.tsx`、`apps/desktop/src/renderer/features/bots/__tests__/agentBotActivityCindyView.test.tsx`
- 增量规范：`projects/cindy/openspec/specs/agent-bot-full-duplex/spec.md`
