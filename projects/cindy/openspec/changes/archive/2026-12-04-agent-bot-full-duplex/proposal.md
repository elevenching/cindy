## Why

同一条私聊时间线需要承载多个并发工作的完整回复，用户可以随时补充同一事项或另发指令。

## What Changes

- 在本机 Desktop 的新建 Bot 入口提供独立的「Agent Bot（双全工模式）」，创建后启用。
- 消息先持久受理，经独立的模型判别交给已有活动或新建问答、项目活动。
- 按原活动发布完整回复与项目回执，活动进行状态留在输入区附近。

## Capabilities

### New Capabilities

- `agent-bot-full-duplex`：独立创建、收件、判别、活动执行及时间线交付。

### Modified Capabilities

无。

## Impact

Desktop Bot 创建与私聊入口、受限模型运行、项目派发与活动结果投影。原 Cindy Bot 继续使用现有入口与用户设置。
