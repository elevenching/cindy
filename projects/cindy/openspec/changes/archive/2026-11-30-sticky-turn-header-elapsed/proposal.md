## Why

在桌面普通任务的长输出流中，用户向下滚动查看工作组和工具细节时，顶部的原始用户指令很快滚出视口，用户无法随时确认「正在回答哪条指令、由哪个执行器与模型处理、以及当前回合总耗时多久」。同时，折叠工作组内仅展示分段工具耗时（如 `已工作 Xs`），缺少从用户提问到回答收敛的完整回合墙上耗时展示。

## What Changes

- 为桌面端普通任务对话流（非伙伴、非群聊）的每个有效回合在用户气泡下方增加一条安静的执行状态行（`TurnStatusRow`），按「执行器 · 模型 + 累计总耗时 `HH:MM:SS`」呈现；运行中带呼吸圆点并每秒实时跳动，完成后保留该回合总耗时，并在历史记录中兼容跨引擎读取（CC/Codex/Pi 优先读取持久化 `turnDurationMs`，ACP 及历史回合回退至消息响应区间耗时）。
- 当当前正在执行的回合的用户指令滚出视口顶部时，在消息流视口顶部固定呈现吸顶组合头（`StickyTurnHeader`），将最后一条用户指令（默认两行折叠、可按需展开/收起，长内容不撑满视口）与实时执行状态行一并吸顶展示，并在下边缘保留 1px 分隔线；滑回原消息位置或回合结束后自动退场。
- 将用户消息持久化/实时派发的 `agentMeta.executionModel` 投射到渲染层 `ChatMessage.executionModel`，确保同一任务中途切换执行器或模型后，历史回合仍保留当时实际使用的执行器与模型。

## Capabilities

### Modified Capabilities

- `task-process-disclosure`：补充桌面普通任务每回合执行器/模型/总耗时状态行，以及运行中滚动吸顶用户指令与状态组合头规范。

## Impact

- 影响 `apps/desktop` 渲染层消息模型与普通任务流组件（`ccAgent.types.ts`、`makerChatStore.ts`、`messageWorkGroups.ts`、`turnHeaderModel.ts`、`TurnClockContext.tsx`、`TurnStatusRow.tsx`、`StickyTurnHeader.tsx`、`useStickyTurnHeaderVisibility.ts`、`MessageStream.tsx`、`CCAgentSessionView.tsx`、`globals.css`）及全部 12 种语言本地化文案。
- 不改动右下角 `RunningStatusBar` 现有计时逻辑，不影响伙伴对话、群聊、移动端、数据库 schema 或跨端线协议。
