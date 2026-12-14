## 1. System 1 目标连续性调度

- [x] 1.1 在 `agentBotRoutingHistory.ts` 增加目标责任连续性与工作目标/操作对象区分规则，保持既有单活动与多活动独立指令行为。
- [x] 1.2 补充「盘点后批量清理」「剩余/失败项追问」「多活动整理成一份报告」「多活动分别推进」路由回归测试。

## 2. 活动单元跨活动查询、批量操作与定向协调

- [x] 2.1 在 `buddy_activity` 工具定义与共享类型中增加 `list_activities`、`manage_activities`、`coordinate_activities` 参数校验与权限守卫。
- [x] 2.2 实现纯核心模块 `agentBotPeerActivitiesCore.ts` 与 `agentBotPeerCoordinationCore.ts`，覆盖确定性收尾分层检查、批量汇总、限流并发与反竞态生命周期管理。
- [x] 2.3 在 `register.ts`、`agentBotActivityPolicy.ts`、`agentBotActivityInbox.ts`、`agentBotCloseoutRuntime.ts`、`buddyActivity.ts` 接入同伙伴实时查询、宿主直办快速通道、静默协调收尾接续与单汇总交付。

## 3. 验证与交付

- [x] 3.1 补齐工具、核心模块、协调器、收尾守卫与策略单测。
- [x] 3.2 运行定向单测、类型检查与工程守卫、测试卫生、i18n 门禁，并核实本机既有失败与本次改动无关。
- [x] 3.3 同步归档 OpenSpec 变更。
