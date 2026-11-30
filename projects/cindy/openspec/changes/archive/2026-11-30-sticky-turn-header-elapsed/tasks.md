## 1. 数据投影与纯模型

- [x] 1.1 在 `ccAgent.types.ts` 与 `makerChatStore.ts` 中将用户消息 `agentMeta.executionModel` 投射至 `ChatMessage.executionModel`。
- [x] 1.2 在 `messageWorkGroups.ts` 与 `turnHeaderModel.ts` 中新增 `turn_status` 渲染项、执行器与模型显示名解析、跨引擎耗时回退逻辑及 `HH:MM:SS` 时钟格式化。

## 2. 组件、吸顶判定与接入

- [x] 2.1 新增 `TurnClockContext.tsx`、`TurnStatusRow.tsx`、`StickyTurnHeader.tsx` 与 `useStickyTurnHeaderVisibility.ts`，隔离秒级计时订阅、支持长指令两行折叠与展开/收起，并在 `globals.css` 接入壁纸主题选择器。
- [x] 2.2 在 `MessageStream.tsx` 与 `CCAgentSessionView.tsx` 中接入普通任务回合状态行与吸顶头部（保持伙伴对话与右下角 `RunningStatusBar` 不变）。

## 3. 多语言、测试与视觉核对

- [x] 3.1 为 12 种语言补充 `chat.turnHeader` 本地化文案，并更新 `task-process-disclosure` 规范。
- [x] 3.2 补齐并运行 `turnHeaderModel` 单测、`stickyTurnHeader` 组件测试、既有虚拟化/设计规范检查及 `sticky-turn-header` 双主题 `ui:check` 截图核验。
