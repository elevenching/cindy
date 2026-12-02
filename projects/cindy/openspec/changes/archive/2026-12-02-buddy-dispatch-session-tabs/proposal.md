## Why

伙伴派发工作后，执行会话占用普通任务列表，打开它还会切走正在查看的聊天或工作台。

## What Changes

- 按可核实的派发来源收起左栏中的后台执行会话，覆盖旧记录和归档记录。
- 从伙伴近期任务或 Buildr 打开同一设备上的原执行会话时，复用右栏标签。
- 保留待回应通知、历史和原会话的操作能力。核对交付后继续跟进 PR 的绑定、归档保护和待处理入口。
- 在原工作台详情显示关联的 PR 链接和实际跟进状态。伙伴近期任务仅在该会话有已启用的 PR 跟进时显示简短状态。

## Capabilities

### New Capabilities

### Modified Capabilities

- `buddy-activity`：派发会话的列表显示、导航和待回应。
- `workspace-plugin-page`：工作台打开后台执行会话时保留当前页面。

## Impact

范围为桌面任务列表、右栏标签与现有 Buildr 主进程导航入口。任务说明见 [任务说明](@task/buddy-dispatch-session-tabs)。
