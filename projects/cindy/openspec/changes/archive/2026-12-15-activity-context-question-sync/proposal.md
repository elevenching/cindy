## Why

主聊重复转交活动答复，活动页又把执行任务的输入误作活动背景。活动根据执行回执提问时，用户在主聊看不到卡片。

## What Changes

- 主聊只自动补充自身相关答复，保留用户明确引用。
- 移除反查执行任务输入的展示。
- 将活动原生问题同步到所属主聊，沿用同一请求处理。

## Capabilities

### Modified Capabilities

- agent-bot-full-duplex
- buddy-activity

## Impact

桌面主聊路由、活动记录与原生提问。无需迁移数据库。
