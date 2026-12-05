## Why

Agent Bot 的独立项目活动需要对最初目标、后续补充和最终验收负责。执行回执当前依靠主私聊复核，追加要求也缺少跨重启的活动归属。

## What Changes

- 将项目活动的复核、失败和缺回执处理交给原活动的隔离执行。
- 持久保存目标来源及执行归属，复核当前目标和确切证据。
- 延续现有原生决策和审批入口，最终结果或需要用户介入的事项才回到时间线。

## Capabilities

### Modified Capabilities

- `agent-bot-full-duplex`：项目活动独立督办及目标对账。

## Impact

本机 Desktop Agent Bot、伙伴活动及原项目会话。复用现有存储、任务受理和权限机制。
