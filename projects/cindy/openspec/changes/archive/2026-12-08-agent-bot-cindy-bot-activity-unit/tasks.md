## 1. MCP 工具契约与活动监督底座

- [x] 1.1 更新 `packages/lizi-mcps/src/xdt-helper/buddy_activity.ts`（将 `dispatch.kind` 设为可选，补充 Agent Bot 活动统一查改、无项目执行下沉及成熟监督调用描述），运行 `pnpm --filter @cindy/mcps test && pnpm --filter @cindy/mcps build` 验证通过。
- [x] 1.2 更新 `apps/desktop/src/main/maker-ipc/buddyActivity.ts`（`ActivityContext.duplex.laneSessionId`、统一 `resolveBuddyProjectDispatchPlan` 与 `assignmentMessage`、活动 `lane` 检查点派发与恢复、`run` 放开活动单元 `continue`/`publish`、漏回执与未调用兜底、无 `project_path` 派发与归档防唤醒守卫）及 `apps/desktop/src/main/task-management/buddyArchiveGuard.ts`，通过 `buddyActivity.test.ts` 验证。
- [x] 1.3 扩展 `apps/desktop/src/main/maker-ipc/botTaskCoordination.ts` 的 `readBuddyActivityCheckpoint`，支持 `role='thread'` + `route_key` 校验及活动归档防唤醒返回 `'recipient-changed'`，保留旧主聊遗留检查点结算，通过 `botTaskCoordination.test.ts` 验证。

## 2. 宿主编排、策略提示词与前端细节

- [x] 2.1 更新 `apps/desktop/src/main/maker-ipc/register.ts`（删除 `agentBotProjectReview` 与全局串行 `reviewQueue`、接入 `resolveDuplexLane`/`hasDuplexAttention`、在 `buddyActivityCallback` 统一处理所有者输入/检查点/协调事件并允许省略 `project_path`、避免重复发布并对齐 `activityRunning` 投影），并删除 `apps/desktop/src/main/maker-ipc/agentBotProjectReview.ts`；通过 desktop 类型检查与相关单测验证。
- [x] 2.2 更新 `apps/desktop/src/main/maker-ipc/agentBotActivityPolicy.ts` 行为策略提示词（非阻塞协调边界、项目查改统一交接、无项目查改下沉、成熟检查点督办，移除过期审单助手）及 `apps/desktop/src/renderer/features/bots/agentBotActivityMessages.ts` 过滤检查点 `update_plan` 卡，通过 `agentBotActivityPolicy.test.ts` 与 `AgentBotActivityProcess.test.tsx` 验证。

## 3. 权威知识与代码地图同步及验证

- [x] 3.1 更新长期知识正文 `projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md`、索引 `projects/cindy/knowledge/index.yml` 及仓库代码地图 `docs/dev-rules/repo-map.md`（同步三层双向流说明、消除 `query`/`project` 区分、接入检查点协调定位并移除已删除的 `agentBotProjectReview.ts` 引用），通过 `pnpm check:dev-docs` 与链接核对。
- [x] 3.2 执行桌面定向 Vitest 全套、`pnpm --filter desktop typecheck`、`pnpm --filter @cindy/mcps test && pnpm --filter @cindy/mcps build` 及仓库工程/卫生/i18n/术语门禁，确认全部通过。

日常 Cindy Dev 的真实模型验收留到候选启用后。全量变更截图入口受既有夹具导出缺失影响，活动近况和收尾使用定向深浅主题四种场景验证。
