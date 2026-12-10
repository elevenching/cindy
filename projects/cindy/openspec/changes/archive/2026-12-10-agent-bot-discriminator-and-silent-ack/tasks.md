## 1. 引擎系统槽与压缩同步

- [x] 1.1 在 `packages/maker-core` 三类引擎为 `pureSystemPrompt: true` 剔除全部无关宿主/助手提示词、人设与 MCP，启用 Claude Code 纯字符串 `systemPrompt` + `compactWhenFull` + `flushPendingAutoCompact`、Codex 纯 `developerInstructions` 及 Pi `--system-prompt` + `--no-tools`。
- [x] 1.2 打通 `local-agent/runtime.ts` 与 `agentBotDuplex.ts` 的 `compact_boundary` -> `compacted` 事件透传及回合末等待。

## 2. 判别层上下文、账本隔离与纯上下文引用

- [x] 2.1 固定路由规则迁入 `instructions` 系统/开发者槽，取消 640/800/1200 字常规截断并引入极简骨架 + `activityEvents` 与 48,000 字极端保护。
- [x] 2.2 隔离全量开放活动账本与每轮 `appendableActivityIds`/`ineligibleActivityIds`/`pinnedActivityId`，根除虚假 `removed`，接入压缩后重锚与非观测路径最小清单兜底。
- [x] 2.3 主聊引用改为纯上下文参考 `quotedReference`，删除 `detachActivity` 补丁，强化多意图按原话保真切片与下游专属投递。

## 3. 活动纯受理静默与轻状态入口

- [x] 3.1 更新 `hand-off` 技能、活动执行策略与 `buddy_activity` 工具说明，支持纯受理确认主动 `silence`。
- [x] 3.2 持久化并广播 `executionAction` / `silent` 元数据，补齐主聊用户气泡旁轻状态与快捷「查看活动」入口及 13 语言词条。

## 4. 规范、知识文档与验证交付

- [x] 4.1 同步更新 `agent-bot-full-duplex` OpenSpec 主规范与 `agent-bot-full-duplex.md` 架构知识文档。
- [x] 4.2 补齐跨包测试，执行类型检查、适用门禁、下次启动构建及启用后复验，并在正式报告记录结果。保留既有基线失败，按用户确认采用真实 Pi 与本地模拟供应商的压缩串接证据，本轮未触发真实供应商压缩。
