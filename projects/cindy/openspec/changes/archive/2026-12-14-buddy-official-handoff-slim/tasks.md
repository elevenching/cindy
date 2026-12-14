## 1. 普通伙伴回归官方通道与提示词

- [x] 1.1 恢复 `botProjectTemplate.ts` 的官方 `hand-off` 技能正文与官方 `AGENTS.md` 文本，保留 `officialHandoffSkillContent`/路径导出并提升模板版本；更新 `botProjectTemplate.test.ts` 与 `buddyHandoffRuntime.test.ts` 断言官方正文、own rules 保留与账号规则追加
- [x] 1.2 恢复 `botSystemPrompt.ts` 与 `teammateGuide.ts` 的官方 `send_to_session` 指引，简化 `buddyHandoffPolicy.ts`（不再提 Agent Bot 技能段落，保留账号交接规则追加）；验证 `botSystemPrompt.test.ts`、`buddyHandoffRuntime.test.ts`、`companion-start-handoff.test.ts` 通过
- [x] 1.3 在 `cindy_helper` 会话能力面隐藏普通会话的 `buddy_activity` 工具，并在 `register.ts` 的 `buddyActivityCallback` 增加 Agent Bot 作用域守卫；验证普通会话工具清单不含 `buddy_activity`，Agent Bot 工具与 `buddyActivity` 单测通过
- [x] 1.4 删除 `buddy_activity` 的 `prepare_restart_continuation`/`resume_restart_continuation` 动作、描述、服务实现与上下文票据字段，移除 `register.ts` 重启票据答复与相关测试；验证 `packages/lizi-mcps` 与 `buddyActivity` 相关测试更新后通过

## 2. 普通伙伴主聊恢复串行

- [x] 2.1 移除 `CCAgentSessionView` 的 `parallelBuddy` 选项与 `opts.parallelBuddy` 分支，保留 Agent Bot `duplexBot`/活动补充的并行发送；验证普通伙伴主聊发送走官方 `sendMessage`，相关渲染测试通过
- [x] 2.2 移除 `ChatInput` 的「独立发送」按钮、`parallelBuddy` 参数与透传，清理相关渲染测试；验证普通伙伴主聊不再出现独立发送入口
- [x] 2.3 移除 `register.ts` 的 `createBuddyParallelExecution`、`legacyPorts` 和普通伙伴分支，要求 `BUDDY_PARALLEL_SEND`/`submitBuddyParallelInput` 仅接受双全工 Agent Bot；删除 `buddyParallelExecution.ts` 与测试，验证 Agent Bot 并行相关测试通过

## 3. 桌面启动恢复回归官方

- [x] 3.1 移除本地 `startupWorkRecovery.ts`、共享类型、`StartupWorkRecoveryDialog`、`startup-work-recovery` IPC/预加载/类型与渲染层 `desktopConfirmation` 分支，恢复官方 `StartupRecoveryDialogs` 与 `CCAgentSessionView` 中断横幅逻辑；验证启动弹窗相关测试更新后通过
- [x] 3.2 恢复 `register.ts` 官方启动自动续跑函数、队列恢复、summary/covered 读取与 `bootstrap-electron.ts` 调用，恢复 `goal-host` 官方观察器并移除 `canRestoreGoal`/`setStartupGoalChoiceHandler`；恢复 `localDb/ipc/sessions.ts` covered reader 与官方 `interrupted-resume-candidates`；验证 `startupInterruptedAutoResume`、`startupQueuedInputResume`、`goal-host` 单测通过
- [x] 3.3 将 Agent Bot 启动对账（已完成输入补发、未完成目标恢复或暂停）挂入启动自动续跑流程，按同一开关自动处理，不依赖本地确认弹窗；验证 Agent Bot 启动恢复相关测试与 `agentBotStartupRecovery` 行为

## 4. 薄增强接回官方入口

- [x] 4.1 将账号派发执行任务模型解析从 `sendToSessionInternal` 移到 `send_to_session` 工具入口的显式参数合并处，同时保留 Agent Bot 派发已有显式传参；验证 `botChatAndDispatchSettings.test.ts` 及显式参数/续办优先级测试
- [x] 4.2 扩展主聊问题卡来源识别：无活动行时用执行会话 `created_by_session` 找到本地伙伴主聊并去重发布 `buddyActivityQuestionSource`，作答继续走官方入口；验证 `buddyActivityQuestionCard`/`buddyActivityQuestionStream` 与问题发布相关测试
- [x] 4.3 新增并接入基于官方任务管理的交付后归档入口：先读 `taskManagementStore.read().enabled`，用官方 `ARCHIVE_CANDIDATE_SELECT`、`taskArchiveKeepReason`、保护区与 `patchSessionMetaInDb` 的 `idleArchiveCutoff` 原子守卫；仅在伙伴完成派发任务回报后的回复轮触发，保留恢复保护与切换 Agent Bot 专用守卫；验证新增归档测试（开关关闭不归档、资格保护、原子守卫、Agent Bot 收尾回归）
- [x] 4.4 确认附件转发挂在官方 `send_to_session` 且普通伙伴派发路径可覆盖原图/引用附件；验证 `handoffSourceAttachments` 相关测试
- [x] 4.5 将左栏隐藏派发任务改为用户偏好默认显示（未保存时 false，已保存 true 继续生效），保留右栏近况面板与标题浮窗切换；验证 `useSidebarFilter`、`sidebarTaskFilters`、`SidebarFilterPopover` 与相关 UI 测试

## 5. 解耦、收尾与验证

- [x] 5.1 让 Agent Bot 活动交付恢复/终态只驱动 Agent Bot 活动行，普通旧活动行不触发普通检查点；验证 Agent Bot 活动、协调、收尾、并行回归测试通过
- [x] 5.2 删除不再使用的普通伙伴活动/并发/启动恢复测试与文件，更新过时测试，确保相关测试全部通过
- [x] 5.3 运行受影响包的定向单测、类型检查与工程门禁（`pnpm test:unit:related` 或具体 vitest 列表、`pnpm --filter desktop typecheck`、`pnpm check:engineering-guards` 等），修正回归
- [x] 5.4 按 `project-verification`/`task-finish` 记录验证并交付：提交到任务分支，集成到本机 `dev`，同步 `origin/dev` 并回读；更新项目知识/OpenSpec 状态；清理工作树与临时资源
