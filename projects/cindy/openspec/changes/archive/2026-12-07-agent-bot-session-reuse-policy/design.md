## Context

参见 `proposal.md` 与现行主规范 [agent-bot-full-duplex](../../specs/agent-bot-full-duplex/spec.md)。当前系统中，判别层通过单一持久零工具会话（`agentBotRoutingHistory.ts`）增量接收活动摘要并输出路由决策；活动单元通过持久原生线程（`register.ts` 中 `ensureBotDmThreadSession`）统筹问答与经由 `buddy_activity` 委派的项目任务（`buddyActivity.ts`）。此前存在三处断层：
1. 判别层缺少显式指向优先、非量化目标连续性/阶段边界规则及活动状态/项目摘要信号，且引用超窗口历史活动时未被补入候选集。
2. 判别层持久 checkpoint 仅按全新会话注入 `routingInstruction`，升级指令不会对存量已建立的原生判别会话生效。
3. 宿主在 `run` 阶段遇到已有 `batch.project` 时直接绕过活动会话向原项目任务 `appendDuplexGoals`，同时多项目/跨交付复用时的目标批次界定、复核当前性检查与发布抑制未按项目粒度和未完批次粒度隔离。

## Goals / Non-Goals

**Goals:**
- 抽离零 Electron 依赖纯策略模块 `agentBotActivityPolicy.ts`，集中承接非量化生命周期推导、活动输入信封构建、新项目目标批次筛选、项目复核当前性校验与发布抑制判断。
- 判别层补充非量化信号（`status`、`projects`、跨重启恢复的 `conclusion`）与超窗口引用活动补全，并通过 `instructionHash` 实现存量判别会话的无损规则升级。
- 移除绕过活动会话的硬续用捷径，让活动会话自主决策直接答复、接续原项目（`continue`）或新开干净项目（`dispatch`），并修复 `previous_activity_id` 拒绝、同活动新项目 `requestId` 唯一性及交付后 `appendDuplexGoals` 批次重置。
- 同步更新 `buddy_activity` 工具描述、Cindy 长期知识库权威正文与索引。

**Non-Goals:**
- 本轮不改桌面「三栏活动工作区」或气泡「补充」UI 入口。
- 不向任何提示词、摘要或结构化协议引入基于轮次/回合数量的量化切分阈值。
- 不在数据库中新增轮次统计列或变更 SQLite schema/migration。

## Decisions

1. **纯策略逻辑抽离至 `agentBotActivityPolicy.ts`**：
   - 理由：隔离 Electron 与 `register.ts` 耦合，使目标筛选、复核当前性、发布抑制与信封组装均可被纯单元测试覆盖。
   - 备选方案：直接散落在 `register.ts` 闭包中；缺点是难以单独验证并增加 `register.ts` 复杂度。
2. **非量化信号与无轮次约束**：
   - 仅透传 `status`（`in_progress | waiting | settled | failed`）、最新 `conclusion` 及关联 `projects` 状态摘要（`id/title/state`）；明确禁止记录与传输累计轮次计数，防止模型机械套用轮次门槛打断复杂问题的反复试错排查。
   - 对老活动引用（`replyToClientId` 滑出最近 12 条空闲窗口）由 `agentBotDuplex.ts` 通过 `resolveQuotedActivity` 动态 hydrate 到 `chat.activities` 并置入候选，确保判别可选。
3. **判别层 checkpoint `instructionHash` 兼容**：
   - 保持 `version: 1` 不破坏既有持久文件格式；新增可选 `instructionHash` 字段。当存在 `resume` 且 `instructionHash` 缺失或不一致时，仅在本次增量消息前拼入一次性规则更新头并落盘新哈希，既保留原判别会话历史又确保新规则立即生效。
4. **移除 `batch.project` 绕过捷径与多项目隔离**：
   - 在 `register.ts` 移除 `if (batch.kind === 'project' && batch.project)` 直接转发分支，统一经过 `lane`（`ensureBotDmThreadSession`）。
   - `buddyActivityCallback` 在 Agent Bot 活动上下文里：
     - `read` 仅返回并校验所属活动 `rootClientId` 的项目；
     - `dispatch` 拒传 `previous_activity_id`（提示活动内用 `continue` 续办、新开省略 `previous_activity_id`），并用 `requestId: source.id` 避开同活动多阶段复用同 `key` 的 ID 冲突；
     - `appendDuplexGoals` 在 `ctx.phase === 'completed'`（交付后接续）时重置 `inputIds`、`parallelReplyToClientId`、`assignmentInputId` 与 `assignments`，避免把上轮已发布的旧目标重复并入新答复。
     - `shouldSuppressActivityLanePublish` 与 `isDuplexProjectReviewStillCurrent` 分别按认领批次和“未归属任何项目的活跃新输入”精确判断，防止一个项目阻断另一项目发布或旧已完目标阻断新项目。

## Risks / Trade-offs

- [取消 `batch.project` 硬绕过后，所有项目内续办多一跳活动层模型判断] → 活动层采用本活动持久原生会话，输入信封紧凑且附带项目快照，能够兼顾“继续返修”与“新开干净会话”的准确路由，避免僵化塞入旧上下文。
- [`instructionHash` 变更会在升级后首条消息多带一次规则文本] → 仅在版本升级后的第一条消息发生一次，随后继续只送纯增量 JSON，对长期缓存与预算影响极小。
- [同时存在 `restoreProjects` 与取消硬绕过] → `restoreProjects` 返回非终态或用于摘要展示的项目信息，不再在 `run()` 阶段阻止活动会话做 `dispatch` 新开决策。
