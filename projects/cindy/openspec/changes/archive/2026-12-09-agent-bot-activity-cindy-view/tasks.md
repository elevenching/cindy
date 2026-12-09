## 1. 活动消息合并与视图复用实现

- [x] 1.1 更新 `apps/desktop/src/renderer/features/bots/agentBotActivityMessages.ts`，将活动线程的过程项（`thinking`、`tool_use`、`tool_result`、系统卡片及交互/错误消息）与主聊公开时间线合并，过滤内部检查点 `update_plan` 与旧审单行并保持稳定顺序。
- [x] 1.2 更新 `apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx`，支持 `activityTranscript.supplement` 直发补充、独立 `draftKeyProp` 引用草稿、保留 `<ModelSelector>` 与完整 `<ChatInput>`（活跃活动可发、已归档严格只读隐藏）、开启 Cindy Bot 实时工作预览与过程折叠，并修复 `dialogueLabel` 非标识目录名截断。
- [x] 1.3 更新 `apps/desktop/src/renderer/features/bots/AgentBotActivityProcess.tsx` 与 `apps/desktop/src/renderer/features/right-sidebar/plugins/dm-thread/DmThreadTabBody.tsx`，传入普通伙伴 `botIdentity` 复用 Cindy Bot 完整对话视图，保留标题、查看执行会话、归档/恢复、收尾与降级历史活动补充入口。

## 2. 自动化测试与门禁核验

- [x] 2.1 更新 `apps/desktop/src/renderer/features/bots/__tests__/AgentBotActivityProcess.test.tsx` 并新增 `apps/desktop/src/renderer/features/bots/__tests__/agentBotActivityCindyView.test.tsx`，覆盖消息合并保序、Cindy Bot 头像与过程折叠块渲染、活动与主聊的引用草稿隔离、归档只读及恢复入口、收尾与关联执行会话及 `dialogueLabel` 截断修复。
- [x] 2.2 运行定向 Vitest、Desktop 类型检查及仓库工程/测试卫生/色彩/设计资产/i18n/术语/文档门禁。

## 3. 交付与实际启用

按任务工作台跟踪规范归档、个人 dev 交付、重启前构建和资源回收。统一重启后，从日常入口复验活动补充发送、附件与引用、模型和思考力度、窄栏布局及归档恢复，再结束工作台。
