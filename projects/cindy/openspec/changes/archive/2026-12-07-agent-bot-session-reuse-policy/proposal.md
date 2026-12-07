## Why

Agent Bot 双全工目前的判别层缺少「显式指向优先」与「非量化目标连续性及阶段边界」的明确规则，也不感知活动生命周期状态和关联项目任务摘要，容易因同模块/同仓库语义或表面线索把独立新阶段误并入旧活动；同时活动单元对已有项目任务存在直接绕过活动层的硬续用捷径。本次在 `[任务说明](@task/8feab54e-d837-8a45-8e72-fbe67a2044cc)` 下补齐判别层与活动单元两层一致的非量化会话复用与新开判定策略，避免无休止累加跨阶段历史包袱。

## What Changes

- 判别层（并入已有活动 vs 新开活动）与活动单元（接续原项目任务会话 vs 新开干净项目任务会话）共用一套非量化判定尺子：显式指向优先，按目标连续性与阶段边界判断，严禁按量化轮次数字切分。
- 宿主向零工具判别层补充非量化客观上下文信号（活动生命周期状态、跨重启恢复的最新结论、关联项目任务摘要），并在引用回复滑出近期窗口的老活动时将其补入候选集。
- 移除宿主对已完成/已有项目任务直接绕过活动会话硬转发的旧捷径，统一经持久活动会话结合项目快照与显式指向决定接续或新开；交付后接续与同活动内新开项目任务各自独立界定待核验目标批次、独立核验并独立发布。
- 同步更新 `agent-bot-full-duplex` 主规范及 Cindy 长期知识库权威正文；「三栏活动工作区」与「补充入口 UI」优化不在本轮范围内。

## Capabilities

### New Capabilities

### Modified Capabilities
- `agent-bot-full-duplex`: 为判别层和活动项目委派增加显式指向优先、非量化目标连续性与阶段边界判定规则，以及活动与项目任务状态的非量化上下文信号与多项目批次独立交付语义。

## Impact

- 桌面端双全工调度、判别上下文、项目委派与策略纯模块：`apps/desktop/src/main/maker-ipc/`（`agentBotActivityPolicy.ts`、`agentBotDuplex.ts`、`agentBotRoutingHistory.ts`、`buddyActivity.ts`、`register.ts`）。
- 伙伴活动 MCP 工具描述：`packages/lizi-mcps/src/xdt-helper/buddy_activity.ts`。
- 长期知识库权威正文与索引：`projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md`、`projects/cindy/knowledge/index.yml`。
