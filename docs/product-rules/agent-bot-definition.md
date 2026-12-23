# Agent Bot 定义

> **读取时机**：修改 Agent Bot 定义、任务归属、主聊派发或执行回执表达之前
> **适用路径**：`projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md`、`projects/cindy/knowledge/index.yml`、`apps/desktop/src/main/maker-ipc/agent-bot-rules/**`、`apps/desktop/src/main/maker-ipc/agentBotDirect.ts`、`apps/desktop/src/main/maker-ipc/agentBotMainChatTools.ts`、`apps/desktop/src/main/maker-ipc/agentBotMainChatRoute.ts`、`apps/desktop/src/shared/agentBotMainChatTools.ts`、`apps/desktop/src/main/maker-ipc/dispatchReceipt.ts`

Agent Bot 的唯一权威产品结构见[Agent Bot 的产品结构](../../projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md)，只按模型、助手规则、目标、任务、其他工具与技能五项归类；本文只作为开发规则入口，不复制知识正文。

核心红线：Agent Bot 主聊不支持 ACP 引擎，主聊路由仅使用本地 Claude Code / Codex / Pi（ACP 继续作为普通伙伴聊天引擎与执行会话引擎）；助手规则收敛在 `agent-bot-rules/` 单源维护，主聊与内部路由事件统一采用自然文本 + `cindy-actions` 协议，不保留旧 JSON 主聊协议或静默回退路径。项目或 Agent Bot 的只读查询直接使用所属工作目录，不创建工作树；涉及代码、文档、配置或规则等持久修改时先确定归属，再在独立工作树中写入。主聊工作空间绝不用于执行，未收到真实任务回执前不得声称已开始或已完成。主聊先答复用户，按需在后台综合未受理的追加要求并提出受限的目标与任务动作，收尾与归档闭环由宿主校验授权与前置条件。
