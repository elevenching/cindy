## Context

参见 `proposal.md` 与现行主规范 [agent-bot-full-duplex](../../specs/agent-bot-full-duplex/spec.md)。此前 Agent Bot 活动单元在底层虽然复用 `ensureBotDmThreadSession(..., { activity: true })` 的 Cindy Bot 线程会话（`role='thread'`），但在外层叠加了两层割裂机制：
1. 独立审单链路：`buddyActivity.ts`、`agentBotProjectReview.ts` 与 `register.ts` 的全局串行 `reviewQueue` / `reviewDuplexProject`，在执行会话回报后强塞严格 JSON 覆盖率审单指令，并禁止活动单元自身调用 `buddy_activity` 的 `continue` / `publish`。
2. 人工拆分与强制绑定项目：活动单元内强行要求 `project_path` 且区分 `kind='query'` 与 `kind='project'`（其中 `project` 强建隔离 Worktree，无项目查改禁止下沉执行会话），使无项目耗时工作阻塞活动单元自身。

## Goals / Non-Goals

**Goals:**
- 让 Agent Bot 活动单元直接复用成熟的 Cindy Bot 执行监督闭环：`BUDDY_ACTIVITY_CHECKPOINT_PREFIX` 内部检查点直投活动单元线程会话（`laneSessionId`），由活动单元自主调用 `buddy_activity` 的 `read`、`continue`、`publish` 与 `post` 完成核验、续办、追问与主对话交付。
- 取消活动单元内 `query`/`project` 执行区分：让 Agent Bot 活动内的 `buddy_activity(dispatch)` 省略 `kind`，项目内查询/修改统一薄交接给项目执行会话（按成熟 Cindy Bot 方式在项目目录运行，不额外创建隔离 Worktree），无已登记项目的查改事项允许省略 `project_path` 下沉到独立无项目执行会话（`projectDir: null`），保持活动单元非阻塞。
- 完整保留既有 Agent Bot 主对话共享时间线、判别分流、多活动并行、`post`/`silence`/`observe`、跨活动协作、活动统一收尾、归档禁追加防唤醒语义，以及存量独立 Cindy Bot 全部能力。

**Non-Goals:**
- 不改变独立 Cindy Bot 主私聊的 `kind=query|project`、`previous_activity_id`、`delivery=current_reply` 与「独立发送」原有语义。
- 不更改 SQLite schema 或新增数据库迁移。
- 不修改桌面三栏活动工作区或补充入口的整体交互布局（仅过滤活动过程流中内部检查点轮次的 `update_plan` 卡）。

## Decisions

1. **检查点直投活动单元线程会话（替代 `agentBotProjectReview` 与全局 `reviewQueue`）**
   - 理由：普通 Cindy Bot 已跑通基于 `BUDDY_ACTIVITY_CHECKPOINT_PREFIX`、`botTaskCoordination.ts` 与 `buddy_activity`（`read`/`continue`/`publish`）的完整监督、恢复与漏回执核对链路。将 `ActivityContext.duplex` 扩展可选的 `laneSessionId` 后，活动单元即可在独立线程上下文里并发处理检查点，不再受全局串行 `reviewQueue` 阻塞或机械 JSON 格式限制。
   - 备选方案：保留独立 `reviewDuplexProject` 仅放宽 `query` JSON 校验；缺点是继续维持双轨代码与机械审单体感，违背「活动单元与执行会话复用 Cindy Bot 成熟机制」的目标。
2. **`botTaskCoordination.ts` 与 `resolveDuplexLane` 双重归档防唤醒守卫**
   - `readBuddyActivityCheckpoint` 为 `context.duplex` 分支校验 `bot_session_links` 的 `role='thread'` + 精确 `route_key`，并核对活动根消息未归档（`readAgentBotArchiveTime === null`）；已归档或失配时返回 `'recipient-changed'`，防止后台执行完成时意外唤醒已归档活动。
   - 升级兼容：对于旧版本遗留在主聊 `canonical` 会话队列中的 duplex 检查点，`readBuddyActivityCheckpoint` 继续返回 `'covered'` 将其安全清理，而 `recoverCheckpoint` 检测到 `checkpoint.sessionId === parentSessionId` 时自动迁移至 `resolveDuplexLane` 后重新投递。恢复输入队列时安全结算旧独立审单输入，由持久执行回执重新建立检查点。
3. **检查点轮次的漏动作兜底**
   - 在成熟独立 Cindy Bot 里，模型收到检查点后可能忘记调用 `publish`/`continue` 而是直接回复文本；在 Agent Bot 活动单元中，因为活动过程隐藏内部私有回复（`botPrivateReply`），若检查点轮次结束时仍无交付、续办或提请处理的主动发言，`onTerminal` 会向主对话发出带任务链接的 `attention` 提醒且结算目标状态，避免活动永久挂起在 `reviewing`。
4. **消除活动单元内 `query`/`project` 执行区分与允许无项目执行下沉**
   - `resolveBuddyProjectDispatchPlan` 新增 Agent Bot 活动模式：无论 `kind` 为何值或省略，均统一返回 `{ projectDir: dispatch.project_path ?? null, isolatedWorktree: false }`。无 `project_path` 时显式传 `null` 防止继承 Bot 私有工作区为项目目录，同时拒绝附带 `workbench_url`；有 `project_path` 时在已登记项目目录运行，读写权限继续沿用会话与宿主授权规则。
   - `buddyArchiveGuard.ts` 移除对 `kind = 'project'` 的依赖，仅以 `json_type(context_refs_json, '$.duplex') = 'object'` 识别双全工执行归档守卫。

## Risks / Trade-offs

- **[活动单元模型可能像普通对话一样在检查点轮次忘记调用 `publish`]** → 通过精准检查点指引、`onTerminal` 未调用兜底提醒与 `settleDuplexTargets` 联动保障主对话不丢通知。
- **[取消新建隔离 Worktree 后同项目多任务可能写同一目录]** → 这是与陈俊日常使用的成熟「Cindy Bot + 执行会话」一致的刻意取舍（`isolatedWorktree: false`），同时在 `agentBotActivityCloseout` 保留对历史或已有受管 Worktree 的安全盘点与回收能力。
- **[独立 Cindy Bot 回归风险]** → 独立 Cindy Bot 全部逻辑保留在 `!ctx.duplex` / `!isAgentBotActivity` 分支，接口与行为保持向后兼容。
