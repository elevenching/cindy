# Agent Bot 定义

> **读取时机**：修改 Agent Bot 定义、任务归属、主聊派发或执行回执表达之前
> **适用路径**：`projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md`、`projects/cindy/knowledge/index.yml`、`apps/desktop/src/main/maker-ipc/agentBotDirect.ts`、`apps/desktop/src/main/maker-ipc/dispatchReceipt.ts`

Agent Bot 的唯一产品结构见[Agent Bot 的产品与架构](../../projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md)，按模型、助手规则、目标、任务、其他工具与技能组织。本文只保留开发规则入口，不复制知识正文。

任务归属与工作树规则如下。项目或 Agent Bot 的只读查询直接使用所属工作目录，不创建工作树。涉及代码、文档、配置或规则等持久修改时，先确定归属，再创建或复用独立工作树，所有写入在工作树完成。
