## Why

此前 Agent Bot 虽然底层共享了同一套伙伴配置与记忆，但在活动单元外层叠加了独立的机械 JSON 审单流（`agentBotProjectReview.ts` 与全局串行 `reviewQueue`），并强行区分 `query` / `project` 执行会话且拒绝无已登记项目的派发，导致活动单元体感割裂、易被无项目查询/修改阻塞，且与陈俊日常顺手的「Cindy Bot + 执行会话」闭环脱节。本次改造在完整保留 Agent Bot「无限群成员的动态群聊」产品形态的基础上，将活动单元与执行会话两层收敛到成熟的 Cindy Bot 监督闭环之上，并让有项目与无项目的查改工作统一下沉执行。

## What Changes

- **活动单元复用成熟 Cindy Bot 检查点监督闭环**：移除独立的 `agentBotProjectReview.ts` 机械 JSON 审单提示词、解析器与全局 `reviewQueue`，将执行会话的完成、失败与漏回执检查点（`BUDDY_ACTIVITY_CHECKPOINT_PREFIX`）直投活动单元线程会话（`role='thread'`），由活动单元使用 `buddy_activity` 的 `read`、`continue`、`publish`（直接交付主对话，不使用 `delivery="current_reply"`）与 `post` 完成核验、续办、追问与交付；存量未结算或重启恢复中的旧主聊检查点自动迁移或安全结算。
- **消除活动单元内 `query`/`project` 执行区分并支持无项目查改下沉**：Agent Bot 活动内 `buddy_activity(dispatch)` 的 `kind` 参数改为可选，查询与修改共用同一套派发与接续链路；传入已注册 `project_path` 时按成熟 Cindy Bot 方式在项目目录启动执行会话（不另建隔离 Worktree，读写仍受本轮授权与工作区约束）；省略 `project_path` 时派发不绑项目的独立执行会话（`projectDir: null`，禁止附带 Buildr 工作台链接），保持活动单元作为非阻塞协调者，仅由活动单元直接处理无需执行的轻量沟通与汇总。
- **叠加并保全 Agent Bot 动态群聊边界**：继续保留单一主对话共享时间线、零工具判别分流、多活动并行、`post`/`silence`/`observe`、多活动协作、统一收尾归档、归档期间禁追加/禁自动恢复/禁检查点唤醒语义，以及存量独立 Cindy Bot（含 `kind=query|project`、`previous_activity_id`、`delivery=current_reply`、独立发送）的全部现有能力。

## Capabilities

### New Capabilities

### Modified Capabilities
- `agent-bot-full-duplex`: 更新活动单元督办机制为复用 Cindy Bot 检查点闭环，消除活动单元内 `query`/`project` 执行会话区分，新增无已登记项目查改下沉独立执行会话要求及归档防唤醒边界。

## Impact

- 伙伴活动 MCP 工具：`packages/lizi-mcps/src/xdt-helper/buddy_activity.ts`
- 桌面端双全工宿主、活动编排、检查点校验与策略：`apps/desktop/src/main/maker-ipc/buddyActivity.ts`、`apps/desktop/src/main/maker-ipc/botTaskCoordination.ts`、`apps/desktop/src/main/maker-ipc/register.ts`、`apps/desktop/src/main/maker-ipc/agentBotActivityPolicy.ts`、`apps/desktop/src/main/task-management/buddyArchiveGuard.ts`（及移除 `apps/desktop/src/main/maker-ipc/agentBotProjectReview.ts`）
- 桌面端活动消息展示：`apps/desktop/src/renderer/features/bots/agentBotActivityMessages.ts`
- 权威知识与代码地图：`projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md`、`projects/cindy/knowledge/index.yml`、`docs/dev-rules/repo-map.md`
