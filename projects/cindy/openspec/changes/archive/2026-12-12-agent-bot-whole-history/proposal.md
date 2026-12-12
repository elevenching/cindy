## Why

用户采纳上一轮长方案后，主聊重建遗漏了推荐结论。格式重试改变了原本正确的分工，重复裁决又让相同要求得到不同动作。用户看到“开始编码”时，执行还在排队。[任务说明](@task/agent-bot-whole-history)

## What Changes

- 用完整可见的主聊记录重建和接续 System 1，包含主聊直接答复、澄清和活动结果。
- 由 System 1 和活动理解语义。宿主执行结构、身份、权限、证据和防重校验。
- 先实施再收尾按实际阶段执行。派发失败有明确反馈。

## Capabilities

### New Capabilities

### Modified Capabilities

- `agent-bot-full-duplex` 的历史、分工、动作和执行回执。

## Impact

Cindy Desktop、活动工具和调度验收。保留旧消息、已有活动及真实用户的工作现场。
