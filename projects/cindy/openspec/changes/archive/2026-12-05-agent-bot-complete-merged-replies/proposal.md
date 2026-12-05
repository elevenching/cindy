## Why

同一活动里的多条未回复输入可能只发布最后一个原生回合的正文，同时只显示第一条引用。Agent Bot 的聊天工具栏也须沿用普通伙伴控件的显示与输入边界。

## What Changes

- 为合并后的完整答复明确纳入未发布诉求，并用已有来源清单逐条引用。
- 恢复紧凑聊天模型控件，显示保存的路由和生效模型。
- 恢复可见草稿的单行及空稿尺寸，保留正文内部结构和附件。

## Capabilities

### Modified Capabilities

- `agent-bot-full-duplex`

## Impact

仅涉及双全工的原生回合请求与 Desktop 私聊控件，不改变协议与权限。[任务说明](@task/8feab54e-d837-8a45-8e72-fbe67a2044cc)
