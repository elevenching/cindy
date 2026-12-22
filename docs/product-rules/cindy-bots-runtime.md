# 伙伴工具装配

> **读取时机**：修改伙伴的 MCP 挂载、工具权限、Codex 能力路由或 IM 连接之前
> **适用路径**：`packages/maker-core/src/agents/codex/capability-routing.ts`、`apps/desktop/src/main/maker-host/**/{botMcpCatalog,botToolsetAvailability}*`

Agent Bot 的产品结构、目标与任务协作见[Agent Bot 的产品结构](../../projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md)，本页只保留伙伴工具装配、IM 连接与普通伙伴运行时边界。

- **工具与能力边界**：提示词只能承诺实际挂载的能力。伙伴显式加入 `collab` 工具集时，Codex 线程按 `cindy_orca` 实际挂载结果开放工具；未加入、目录未记录或不可用时不开放，权限审核与 Worker 归属不变。
- **IM 平台连接**：飞书／Lark、企业微信与其他消息平台连接凭证只在主进程落成连接；伙伴连接与独立个人机器人连接各自归属、不共用。
- **记忆规则**：伙伴账号级与项目记忆、访客权限及记忆页回执，见[Cindy 记忆](cindy-memory.md)。
- **普通伙伴与执行任务边界**：普通伙伴主聊沿用官方串行发送，通过 `send_to_session` 新建或续办执行任务并使用官方 `hand-off` 与轻量回执，不维护私有活动账本、版本锁或重启票据；派发目录选择、原图与引用附件转发，以及静置满 24 小时后的安全收尾复核与归档守卫，与 Agent Bot 执行任务共用规则。账号级的伙伴交接规则仅适用于普通伙伴，不适用于 Agent Bot 主聊。
