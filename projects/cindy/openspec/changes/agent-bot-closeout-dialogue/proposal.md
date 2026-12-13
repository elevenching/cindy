## Why

收尾时自动插入的「核对中」「已排队」占用主对话与活动对话的位置，却没有交代值得用户处理的事项。

## What Changes

- 收尾核对和续办受理保留实际状态，普通等待由活动 Agent 决定是否沟通。
- 需要用户决定或宿主复核发现阻塞时，使用具体收尾事实。完成后保留可核验的归档回执。

## Capabilities

### Modified Capabilities

- `agent-bot-full-duplex`：调整收尾对话的发布条件。

## Impact

影响桌面 Agent Bot 主对话和活动对话的收尾消息。沿用收尾授权、回报检查点、待确认项和归档回执。
