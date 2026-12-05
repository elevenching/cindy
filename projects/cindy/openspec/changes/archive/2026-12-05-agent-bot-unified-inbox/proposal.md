## Why

Agent Bot 的本机发送发生持久化预检冲突，跨设备普通发送能绕过判别器。用户需要在同一时间线连发，并以简洁气泡查看每项答复。

## What Changes

- 宿主按伙伴配置统一受理本机、设备互联和云端私聊，并拦截对 Agent Bot 主会话的原生流式发送。
- 收件反馈显示在气泡旁，保留常驻发送和完整答复。
- 让新建与设置使用可用模型，并修复输入框和模型选择器交互。

## Capabilities

### Modified Capabilities

- `agent-bot-full-duplex`

## Impact

Desktop 伙伴私聊、通用宿主收件、模型选择及聊天呈现。[任务说明](@task/8feab54e-d837-8a45-8e72-fbe67a2044cc)
