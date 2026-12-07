## Why

桌面重启有多条自动恢复路径，用户无法统一选择，通用续跑可能丢失活动回执关联。

## What Changes

启动时集中确认中断活动和会话。保留静默结果补发，暂停未选任务并清除旧运行状态。

## Capabilities

### New Capabilities

- `startup-work-recovery`：桌面启动确认与活动回执。

## Impact

桌面启动、持久输入、活动回执和启动弹窗。沿用现有数据库及本机权限边界。
