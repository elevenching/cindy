## Why

个人增强混用了关注与派发关系、任务上下文与个人设置，导致用户任务消失、设备状态不一致和后台指令重复。按[任务说明](@task/dev-feature-boundaries)恢复公共入口的选择权。

## What Changes

- 按真实派发归属过滤任务，统一设备灯与列表。隔离个人指令和过程提示。
- 统一恢复设置与模型切换判断，随包主题按需选用。复用官方公共路径，拆出伙伴判断。

## Capabilities

### New Capabilities

- `dev-feature-boundaries`: 限制个人扩展对公共任务的影响。

### Modified Capabilities

## Impact

影响桌面任务列表、引擎启动、插件主题与中断恢复。沿用原持久数据和协议。
