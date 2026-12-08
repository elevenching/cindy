## Context

参见 `proposal.md` 与现行主规范 [agent-bot-full-duplex](../../specs/agent-bot-full-duplex/spec.md)。前序改造将 Agent Bot 活动单元收敛至成熟 Cindy Bot 会话与监督闭环，而实际使用中暴露出收尾阶段的两个交互边界漏洞：
1. `register.ts` 的 `closeoutSessionBusy` 直接调用 `hasIdleReleaseQueuedWork`，而 `AgentInputCoordinator.hasQueuedItemWhere` 会覆盖当前正在执行中的 `state.activeTurn.item`。
2. `agentBotDuplex.ts` 在 `route()` 时将处于收尾中的活动继续保留在可追加候选 `activities` 中，且 `agentBotRoutingHistory.ts` 未约束「查询某活动/收尾到底在做什么」不得追加到被查活动，同时新开的只读查询活动缺乏同主聊来源活动的实时状态快照。

## Goals / Non-Goals

**Goals:**
- 让收尾轮次自身的执行（包括超时换源自动续跑场景）不再触发 `closeoutSessionBusy`，同时不削弱对任何真实外部占用的保护。
- 让正在收尾的活动脱离普通盲发可追加候选集并作为只读背景传入判别器；让状态查询类消息路由到独立问答活动并携带同主聊只读状态快照（含活动态、归档态、收尾状态/条目与关联执行会话），在主聊独立回复而不进入或打断被查活动。
- 保持 `runningCloseouts` 全程覆盖至 `finalize` 原子落盘结束，在并发状态查询发生时既不中断收尾中段盘点，又在终态落盘前等待判别队列稳定并复核输入版本与零待判输入。

**Non-Goals:**
- 不修改用户在「工作」Agent Bot 中留存的真实活动 `4ee3f041` 或真实生产库数据。
- 不修改 SQLite schema，不改变「仅归档」与显式批准保留工作树（`保留工作树并继续收尾`）的现有契约。
- 不改变「显式补充（`activityRootId`）」直接定位未归档活动的直达语义（含在活动底部输入显式补充或确认回复）。

## Decisions

1. **独立的 `hasCloseoutExternalQueuedWork` 占用判断**
   - 思路：在 `idleReleaseInputGates.ts` 新增 `hasCloseoutExternalQueuedWork`，依据 `ownInput` 与 `getAcceptedInputProvenance(id)` 比对 `retrySourceClientId ?? supersedesUserClientId ?? clientId`。只有当当前 `activeTurn` 确实属于本收尾轮次时，过滤掉 `hasQueuedItemWhere` 里匹配的自身条目，并在当前 `activeTurn` 自身正处于 `autoResume` 时放行因该轮次自身而存在的可复原标记，同时依然保留对 `hasPendingQueuedWork`（含其它排队与压缩请求）、`isAutoResumePending`、非自身 `recovery`、以及非 `ownTurn` 时 `hasIdleReleaseQueuedWork` 的全量拦截。
   - 备选方案：修改 `hasQueuedItemWhere` 或 `hasIdleReleaseQueuedWork` 全局行为。因为它们服务于闲置自动释放与调度器重启等多种场景，直接改动会破坏闲置归档保护，故专设 `hasCloseoutExternalQueuedWork` 保持隔离。
2. **`hasBlockingCloseoutInput` 与 `runningCloseouts` 分层守卫**
   - 思路：收尾中段盘点时 `assertCurrent(checkLane, false)` 不因主聊上正在判别尚未落定的其他新输入（如并发状态查询）提前报错自毁；只有在 `finalize` 原子落盘前先等待并发判别 `drainRouting` 落定，再以 `assertCurrent(false, true)` 校验不存在待判未分流输入及本活动未收到新绑定输入，最后通过 `closeoutGuard` 在数据库层原子复核 `inputRevision`。
   - `runningCloseouts` 由 `runActivityCloseout` 在启动时加入，正常完成路径延迟至调用方 `finalize` 完成后由 `release()` 释放，确保收尾汇报与归档落盘间隙不会被并发路由穿插修改。
3. **收尾中活动退出候选与只读背景透传**
   - 思路：在 `agentBotDuplex.ts` 的 `route()` 中按 `isClosing(activity)` 或宿主 `runningCloseouts` 将收尾中活动从 `appendableCandidates` 剥离至 `closingActivities`，引用它时改传 `quotedClosingActivityId`（不再进入 `pinnedRoot` 收尾快速通道，防止误把“引用收尾消息问状态”当成普通回复/收尾）；在 `agentBotRoutingHistory.ts` 扩展 `backgroundActivityIds` 允许 `context.activities` 引用收尾中与已归档活动，同时 `readAgentBotRoute` 对 `activityId` 依然严格只认 `appendableCandidates`。
   - 兜底防线：`register.ts` 的 `bind()` 在非显式指定目标（`!input.activityRootId`）路径拦截把输入绑定到 `runningCloseouts` 内的活动。
4. **同主聊来源活动只读状态快照**
   - 思路：`agentBotLedger.ts` 的 `readAgentBotBackground` 与 `agentBotActivityPolicy.ts` 的 `renderBackground` 接收经同主聊归属校验的 `sourceSnapshots`，即使来源活动没有历史轮次（或仅选中活动 ID）也能将当前 `title`/`state`/`archived`/`closeoutInProgress`/`closeout`/`executions` 与只读查询工具提示注入独立问答活动，使其能借助 `get_task_digest`、`get_chat_history` 等只读工具查清现状并在主聊回答。

## Risks / Trade-offs

- **[状态查询若被用户误在活动详情框内显式 `activityRootId` 发送]** → 保留用户显式选定活动补充的直达权力（避免破坏手动在活动内补指令如「保留工作树并继续收尾」），仅在主聊普通盲发与普通引用回复路径执行收尾中隔离和状态查询分离。
- **[旧持久化 Pi 判别会话缓存旧规则]** → 修改 `routingInstruction` 会自然改变 `routingInstructionHash`，触发 `agentBotRoutingHistory.ts` 既有的 `Updated routing rules` 增量升级提示而不丢失既有候选索引历史。
