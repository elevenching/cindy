## Why

真实运行中暴露出两处与 Agent Bot 活动收尾相关的故障（均在调查活动 `611a5cd2-04f1-5d4e-a81b-3c6c06172d80` 与被查活动 `4ee3f041` 的日志与数据库实证中定位）：
1. **收尾自锁（`The activity is in use`）**：在 `agent` 模式收尾轮次执行期间，宿主 `closeoutSessionBusy` 虽豁免了运行态判断，但仍无条件调用 `hasIdleReleaseQueuedWork`，从而将当前正在执行的收尾轮次自身输入（`state.activeTurn.item`）误判为有排队工作，导致首次调用 `inspect_closeout` 必现自锁，停滞并触发超时换源自动续跑后依然可能因未豁免自身 `autoResume` 或并发判别变化而失败。
2. **主聊查收尾状态被误追加打断收尾**：用户在主聊发送查询某活动或收尾到底在做什么的元查询时，判别层未排除正在收尾的活动且未定义「查状态/排障 ≠ 向被查活动追加指令」边界，宿主也未在 `runningCloseouts` 期间阻断普通判别绑定与提前注入同主聊只读状态快照，导致状态查询被追加进原活动、改写 `inputRevision` 冲毁正在进行的收尾，甚至由原活动自己执行查询。

## What Changes

- **收尾占用检查排除本轮自身、保留真实占用保护**：新增 `hasCloseoutExternalQueuedWork`，精确识别当前收尾轮次自身（含超时换源自动续跑继承的同一输入标识），在盘点与回收时排除本轮自身占用的同时继续严防真实排队输入、压缩、插话、待答交互、外部发送锁与其他在途轮次；区分中段盘点与终态提交时的待判输入守卫，使主聊并发判别其他无关消息不中断收尾中段步骤，而在原子归档落盘前仍等待判别落定并校验零待判输入和完整输入版本。
- **判别层隔离收尾中活动与状态查询并供给只读快照**：`agentBotDuplex` 在判别前将正在收尾（`runningCloseouts` 或存在 `closeout`/`archive_only` 意图）的活动移出可追加候选集，转入 `closingActivities` 与 `quotedClosingActivityId` 只读背景；`agentBotRoutingHistory` 在规则中明确状态查询与收尾中活动绝不可追加、须新开独立问答活动并以 `context.activities` 引用；`agentBotActivityPolicy` 与 `agentBotLedger` 为同主聊来源活动补充实时只读状态快照；`register.ts` 保持 `runningCloseouts` 全程覆盖至 `finalize` 落盘且在 `bind` 兜底拦截将普通判别输入绑定到收尾中活动。

## Capabilities

### New Capabilities

### Modified Capabilities
- `agent-bot-full-duplex`: 明确主聊状态查询与正在收尾活动的判别隔离及只读状态快照注入边界，以及收尾占用检查排除收尾轮次自身、等待并发判别并保留真实占用和归档保护的语义。

## Impact

- 宿主占用门控：`apps/desktop/src/main/maker-ipc/idleReleaseInputGates.ts`
- 双全工调度、判别上下文、策略与账本：`apps/desktop/src/main/maker-ipc/agentBotDuplex.ts`、`apps/desktop/src/main/maker-ipc/agentBotRoutingHistory.ts`、`apps/desktop/src/main/maker-ipc/agentBotActivityPolicy.ts`、`apps/desktop/src/main/maker-ipc/agentBotLedger.ts`、`apps/desktop/src/main/maker-ipc/register.ts`
- 回归测试：`apps/desktop/src/main/maker-ipc/__tests__/closeoutInputOccupancy.test.ts`（新增）、`agentBotDuplex.test.ts`、`agentBotRoutingHistory.test.ts`、`agentBotActivityPolicy.test.ts`、`buddyActivity.test.ts`
- 权威知识：`projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md`
