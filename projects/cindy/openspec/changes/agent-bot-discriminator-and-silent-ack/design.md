## Context

Agent Bot 主对话的路由质量依赖零工具持久判别会话的上下文准确性与前缀缓存稳定性，而主对话气泡与活动细节的平衡依赖活动单元与宿主轻状态栏的职责拆分。

## Goals / Non-Goals

- **Goals**:
  - 判别层仅包含固定路由规则（置于引擎系统/开发者指令槽），零通用宿主提示词、零答复规范、零插件清单。
  - 正常消息与回复全文追加，彻底消除虚假 `removed` 污染，保障压缩后规则常驻与活跃活动重锚。
  - 主聊引用纯作上下文参考，多意图按用户原话保真切片直达下游。
  - 活动单元纯受理确认主动 `silence`，原消息旁以轻状态保留真实派发/执行态与查看入口。
- **Non-Goals**:
  - 不实现已开工错分活动的合并能力。
  - 首期不新接 Anthropic API 服务端压缩；复用现有 Codex 服务端压缩 + 三引擎原生本地摘要能力。

## Decisions

1. **纯净系统提示词与指令槽**：
   - 在 `LocalAgentClient` 上仅对 `durableDiscriminator` 标记 `pureSystemPrompt: true`（不改变普通 `hostToolsOnly` 外部应用会话的提示词与工具语义），在 Claude Code / Codex / Pi 三类引擎下同步剥离 `runtimeConfig.systemPrompt`、`answerDeliveryPrompt`、`ghostRosterPrompt`、`MAKER_*_SYSTEM_PROMPT_APPEND`、伙伴人设与长期记忆，并确保零工具、零 MCP 挂载。
   - 判别层通过 `open({ instructions })` 注入路由规则：Codex 使用 `developerInstructions`，Claude Code 使用纯字符串 `systemPrompt`（替代 `claude_code` preset），Pi 在 `pureSystemPrompt: true` 时使用 `--system-prompt` 替换默认编程提示词与 `--no-tools`。用户消息仅发送结构化 JSON。
   - 旧版未带 `instructionSlot: 'system'` 的判别 checkpoint 触发一次干净重建，确保历史规则不留存在普通用户消息中。
2. **完整上下文与增量账本去污染**：
   - 使用 48,000 字极端保护阈值替代 640 / 800 / 1,200 字常规截断；`updated` 仅在活动新入账或压缩后重锚时下发极简骨架（`id` / `kind` / `goal` / `status` / `note` / `executions`），已入账活动后续变化追加简短 `activityEvents`。
   - `routeAgentBotInput` 的主账本 `activities` 始终覆盖全部未归档开放活动；回执防自触发、`closingCandidates` 与 `selectPinnedContext` 仅通过本轮只读属性 `appendableActivityIds` / `ineligibleActivityIds` / `pinnedActivityId` 限制可追加目标，绝不从 `state.offered` / `state.offeredTurns` 删除未归档活动，从而彻底根除虚假 `removed` 事件。
3. **压缩事件观测与重锚**：
   - `local-agent/runtime.ts` 监听并透传 `compact_boundary`（含 `turnScope === 'background'` 与回合末边界）为 `{ type: 'compacted' }`；Claude Code 新增 `flushPendingAutoCompact()` 供 `runAgentBotModel` 在 `close()` 前等待已触发的回合末 `/compact` 完成。
   - 判别层观测到 `compacted` 后写入 `reanchorNextTurn: true`，下一轮在 `updated` 重锚全部在途未归档活动并标明 `reanchoredAfterCompaction: true`；在不可观测路径（`compactionObservable !== true`）上每轮附带精简 `activeActivities` 兜底清单。
4. **纯上下文引用与多意图保真切片**：
   - 主聊引用向判别层注入完整 `quotedReference`（正文、附件名、来源活动标识、状态 `open`/`closing`/`archived`、来源输入 ID），不再设置 `explicitReplyActivity` 也不再从引用框提供 `detachActivity` 补丁。仅右侧活动详情发送或主聊显式指定「补充该活动」才锁定 `activityRootId`。
   - 多意图 `target.part` 在投递活动单元（常规/收尾）与派发执行会话时只传切片本身与选定背景，不再附带包含其他任务文本的 `Full owner message`。
5. **活动纯受理静默与轻状态入口**：
   - 在官方 `hand-off` 技能、活动执行策略与 `buddy_activity` 工具说明中明确：当 `dispatch` / `continue` 成功且唯一要说的是纯受理确认时调用 `buddy_activity(action="silence")`，其余提问、异常、拆分说明、实质进展与交付照常发布。
   - 在持久化目标元数据上记录 `executionAction: 'dispatched' | 'continued'` 并在 `dispatch`/`continue`/`silence` 成功后实时广播，主聊 `AgentBotActivityInputStatus` 在保留原有 `failed`/`interrupted` 的基础上，呈现轻量的真实派发/进行/静默状态及「查看活动」按钮。

## Risks / Trade-offs

- **模型遵循规则稳定性**：纯受理静默依赖模型遵循 `hand-off` 与活动执行策略调用 `silence`，极端情况下个别模型仍可能输出纯客套话术；此时用户气泡与普通回复流保持可追踪且不丢失状态，后续可按真实运行样本再微调指令权重。
- **压缩时序等待成本**：`flushPendingAutoCompact()` 仅在已到达阈值且 `hostAutoCompactInFlight` 为真时触发等待（设定 45s 上限与中止信号），对常规未达阈值轮次为零延迟。
