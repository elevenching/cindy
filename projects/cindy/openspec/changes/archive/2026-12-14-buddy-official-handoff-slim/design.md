## Context

当前普通伙伴的派发与回报、问题卡、自动归档和部分提示词都围绕本地 `buddy_activity` 工具与活动账本构建；Agent Bot 的活动单元和执行会话也复用同一服务与 `bot_delegations` 活动行。官方基线本身已经具备 `send_to_session` 跨会话派发、官方 `hand-off` 技能、轻量回执、启动自动续跑和受开关控制的任务自动归档。本轮在不大改 Agent Bot 顶层产品架构的前提下，把普通伙伴层迁回官方主链路，同时保留必要的薄能力。

## Goals / Non-Goals

**Goals:**
- 普通伙伴使用官方 `send_to_session` 派发、续办与回报，提示词与技能正文和官方一致（账号交接规则继续追加）。
- 普通伙伴不再触发私有活动工具、检查点状态机、版本锁、发布凭据、重启票据和 4 路并发。
- 薄增强各自独立且通过官方入口工作：附件转发挂官方 `send_to_session`；问题卡读官方提问状态并用官方入口作答；派发模型在派发调用处显式传参；自动归档读官方开关并复用官方资格与原子守卫；左栏隐藏为偏好。
- Agent Bot 的活动、并行、检查点、收尾归档与启动恢复不退化；共享底层解耦。
- 删除不再使用的本地实现和测试，更新受影响的 OpenSpec 能力与项目知识。

**Non-Goals:**
- 不重构 Agent Bot 顶层产品架构，不改变 Agent Bot 主聊判别、活动单元、并行协作与收尾协议。
- 不为普通伙伴新增私有工具或状态机；不新增 SQLite schema 或数据迁移。
- 不改变官方 `send_to_session` 的对外协议和官方任务列表、队列、归档的基本语义。

## Decisions

1. **普通伙伴工具面收敛**
   - 通过 `cindy_helper` 的会话能力面按会话隐藏 `buddy_activity`：仅 Agent Bot 作用域会话（双全工主聊、活动线程、活动执行会话及其 Worker）可见和可调用。
   - 服务回调再加一道生产入口校验，避免旧会话或缓存工具清单绕过；服务内部逻辑保留给 Agent Bot，测试继续覆盖 Agent Bot 流程。
   - 普通伙伴提示词与 `botProjectTemplate` 的 `hand-off` 技能恢复为官方正文（模板版本提升以让已有本地技能更新到官方正文），账号「伙伴交接规则」继续由 `buddyHandoffPolicy` 以追加段落注入。

2. **普通伙伴主聊串行**
   - 移除渲染层「独立发送」按钮与 `parallelBuddy` 选项，普通伙伴发送走既有官方串行 `sendMessage` 路径。
   - `BUDDY_PARALLEL_SEND` 与 `submitBuddyParallelInput` 仅服务双全工 Agent Bot；移除普通伙伴 `createBuddyParallelExecution` 与其私有消息约定，Agent Bot 的 `buddyParallel` 元数据与 `agentBotDuplex` 保持不变。

3. **重启恢复**
   - 删除普通伙伴重启票据动作与服务字段；恢复官方桌面启动自动续跑代码与 `startupAutoResumeSummary` 读取器，遵循 `interrupted-turn-auto-resume-settings.json` 的开关（默认与官方一致开启；关闭时使用官方 `InterruptedTasksResumeDialog`）。
   - 移除本地 `StartupWorkRecoveryDialog`、`startup-work-recovery` IPC 与通用确认弹窗。Agent Bot 启动时仍需要的已完成输入补发与未完成目标恢复，在启动自动续跑流程内按同一开关自动完成（开启则续跑，关闭则标记中断暂停），不依赖普通伙伴确认弹窗。
   - Agent Bot 活动线程的候选恢复继续使用 `includeActivityLanes` 扩展，避免活动线程中断被官方候选查询漏掉。

4. **派发模型显式传参**
   - 删除 `sendToSessionInternal` 内部根据伙伴链接替换默认路由的拦截逻辑。
   - 将账号级 `readEffectiveBotDispatchRoute()` 的解析移到 `send_to_session` 工具入口（以及 Agent Bot 派发已有显式代码处），只有新建本地任务、调用者来自伙伴且调用方未显式指定模型/引擎/设备时才注入显式的 `modelGroup` / `execution` / `agentDeviceId` 参数；显式参数始终优先。

5. **主聊问题卡**
   - 保留现有只读官方提问状态、走官方 `answerUserQuestion`/`RESOLVE_INTERACTION` 的卡片组件。
   - 来源判定在原有活动行分支之外增加官方派发来源分支：读取执行会话的 `created_by_session`，当父会话为本地伙伴主聊且无活动行时，仍以去重 clientId 在主聊发布带 `buddyActivityQuestionSource` 的提醒消息；不新增普通伙伴 activity 行，不改变作答路径。

6. **自动归档**
   - 新增基于官方任务管理服务的交付后归档入口：先检查官方 `taskManagementStore.read().enabled`，再在路由锁内用官方 `ARCHIVE_CANDIDATE_SELECT` 读行、`taskArchiveKeepReason`（`days: 0`）与现有保护/忙碌/等待状态判定，最后通过官方 `patchSessionMetaInDb` 的 `idleArchiveCutoff` 原子守卫归档。
   - 触发点为伙伴收到派发任务的跨会话回报并完成回复轮次（`buddyReceiptTerminal` 识别普通会话来源），只对确认为该伙伴派发的任务尝试；保留手动恢复与临时保护的重试边界。Agent Bot 活动收尾仍使用其专用归档守卫，不改 Agent Bot 收尾流程。

7. **左栏隐藏派发任务**
   - 保留现有筛选器与存储键，但默认值改为官方默认显示全部任务（未保存偏好时 `hideDispatched` 为 false）；已保存的 `true` 偏好继续生效。

## Risks / Trade-offs

- [升级时存在旧的普通伙伴活动行] → 生产入口对非 Agent Bot 会话拒绝 `buddy_activity`；活动服务恢复/终态循环只驱动 Agent Bot 活动，旧行不再触发检查点；旧执行会话按普通任务处理，历史消息保留。
- [现有本地技能文件被官方正文覆盖] → 通过模板版本提升触发现有分层更新，保留用户在 `## Your own rules` 中的内容；账号规则在提示词追加，不写入技能正文。
- [官方自动续跑默认开启可能自动续跑中断任务] → 与官方默认一致，现有 `interrupted-turn-auto-resume-settings.json` 开关继续生效；Agent Bot 启动恢复跟随同一开关。
- [自动归档在用户查看或保护状态未清除时无法立即完成] → 复用官方保护与资格判定，延迟或放弃归档不会阻塞伙伴交付；用户仍可原生归档。
- [Agent Bot 与普通伙伴共享 `buddyActivity.ts` / `botTaskCoordination.ts`] → 不删除共享导出与 duplex 分支，只收窄普通伙伴入口和提示词；以 Agent Bot 回归测试验证不退化。

## Migration Plan

1. 先更新提示词、技能模板与工具暴露，确保普通伙伴走官方通道且 Agent Bot 工具面不变。
2. 移除普通伙伴并发与重启票据，恢复官方启动自动续跑与 Agent Bot 启动恢复挂钩。
3. 迁移派发模型、问题卡来源和自动归档到官方入口并调整左栏默认偏好。
4. 删除废弃文件、更新测试与 OpenSpec；运行定向单测、类型检查、工程门禁与相关回归测试。
5. 交付到本机 `dev` 并同步 `origin/dev`，共享 Cindy Dev 重启由主聊另行协调。

## Open Questions

无。
