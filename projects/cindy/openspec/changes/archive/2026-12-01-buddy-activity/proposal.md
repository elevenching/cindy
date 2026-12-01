## Why

伙伴需要能并行处理长任务和短查询，用户可以随时查看进展，私聊仍适合继续对话。

## What Changes

- 在本机伙伴私聊增加独立的活动入口，显示标题、状态和一句进展，展开后可进入实际执行会话和可选的 Buildr 工作台条目。
- 结构化派发、回报与续办使用同一活动。常规回报在活动内更新，待决定事项使用执行会话原有交互入口，已核实的结论在伙伴私聊出现一次。
- 短查询只建立 Cindy 活动。持久工程工作的项目、工作台任务及证据仍由 Buildr 负责。

## Capabilities

### New Capabilities

- `buddy-activity`：伙伴私聊的后台工作入口及回报约定。

### Modified Capabilities

## Impact

Cindy Desktop、会话绑定的 cindy_helper 工具和既有本机任务归属。复用 Buildr 导航、现有输入队列和 SQLite 委派记录。远程伙伴、群、普通对话和旧委派记录沿用现有入口。
