## Why

项目通过普通会话消息回报后，活动提问可能缺少主聊入口。用户用新指令明确作答后，旧问题也可能继续等待。

## What Changes

- 核实普通回报的项目归属并复用原提问入口。
- 主聊识别待答主题，活动按当前指令逐题判断是否撤回。

## Capabilities

### New Capabilities

### Modified Capabilities

- `buddy-activity` 支持后续指令取代同一活动的待答问题。

## Impact

仅涉及桌面活动路由、活动输入和问题来源解析。沿用原生问题生命周期。
