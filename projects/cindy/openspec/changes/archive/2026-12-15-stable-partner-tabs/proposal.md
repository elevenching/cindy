## Why

[任务说明](@task/stable-partner-tabs) 中的快速切换会留下多个选中项，重载时旧活动还可能改变页签顺序。

## What Changes

- 同一会话按选择顺序原子保存，恢复时合并重复活动页。
- 任务仅预填空缺的活动页，已打开的列表或详情保持原处。
- 两种标签外观在选中前后保持尺寸。

## Capabilities

### New Capabilities

### Modified Capabilities

- `agent-bot-full-duplex` 细化桌面伙伴分层导航的恢复及预填规则。

## Impact

涉及桌面右栏、标签存储与测试，沿用现有表和接口。
