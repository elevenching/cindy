## 1. 宿主收尾占用检查与并发防护

- [x] 1.1 在 `apps/desktop/src/main/maker-ipc/idleReleaseInputGates.ts` 新增 `hasCloseoutExternalQueuedWork`，排除当前收尾轮次自身（含超时换源自动续跑）并保留真实排队、压缩、待恢复和外部占用保护。
- [x] 1.2 在 `apps/desktop/src/main/maker-ipc/register.ts` 更新 `closeoutSessionBusy`、`buildCloseoutResources`、`hasBlockingCloseoutInput` 与 `runActivityCloseout` 释放生命周期（覆盖至 `finalize` 结束）及 `bind` 收尾保护。

## 2. 判别层状态查询隔离与只读背景快照

- [x] 2.1 在 `apps/desktop/src/main/maker-ipc/agentBotDuplex.ts` 将收尾中活动移出可追加候选并透传 `closingActivities` / `quotedClosingActivityId`，在 `execute` 与 `dispatchCloseout` 中提供 `drainRouting` 等待判别落定。
- [x] 2.2 在 `apps/desktop/src/main/maker-ipc/agentBotRoutingHistory.ts` 更新 `routingInstruction`（状态查询隔离与收尾中活动不可追加），支持 `closingActivities`、`quotedClosingActivityId` 与 `backgroundActivityIds`。
- [x] 2.3 在 `apps/desktop/src/main/maker-ipc/agentBotActivityPolicy.ts` 与 `apps/desktop/src/main/maker-ipc/agentBotLedger.ts` 增加同主聊来源活动只读状态快照与只读工具指引，并在 `register.ts` 的 `decide()` / `run()` 接入完整状态与收尾快照。

## 3. 文档同步与回归验证

- [x] 3.1 更新权威架构文档 `projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md`。
- [x] 3.2 新增并扩展单测：`closeoutInputOccupancy.test.ts`、`agentBotDuplex.test.ts`、`agentBotRoutingHistory.test.ts`、`agentBotActivityPolicy.test.ts` 与 `buddyActivity.test.ts`。
- [x] 3.3 运行定向 Vitest 全套、desktop 类型检查、工程/卫生/i18n/术语/文档门禁及 OpenSpec 严格校验，并完成个人 `dev` 交付与重启前静态构建。
