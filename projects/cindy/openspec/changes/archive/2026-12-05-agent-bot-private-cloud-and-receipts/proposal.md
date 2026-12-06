## Why

Agent Bot 的本机私聊已有独立判别与完整回复。手机的云端一对一消息还未进入该路径。已交付的工程活动在原会话接续时，历史委派关系也会拦截新请求的结果回传。

## What Changes

- 复用一对一云端房间、设备归属校验和已有消息去重，接通 Agent Bot 私聊。
- 允许已交付任务中由所属用户发起的新轮次向原伙伴主聊发布可见回执，保持活跃委派的回报契约。

## Capabilities

### Modified Capabilities

- `buddy-activity` 增加 Agent Bot 私聊同步和续办结果的归属规则。

## Impact

Desktop 宿主与 Mobile 私聊，沿用现有 Chat Server 接口。群聊维持现有语义。[任务说明](@task/8feab54e-d837-8a45-8e72-fbe67a2044cc)
