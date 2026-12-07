## 1. 纯策略模块与两层判别上下文实现

- [x] 1.1 新增 `apps/desktop/src/main/maker-ipc/agentBotActivityPolicy.ts`，导出非量化生命周期推导、活动输入信封组装、新项目目标批次筛选、项目复核当前性检查与发布抑制判断，并确保绝不注入轮次计数；通过 `agentBotActivityPolicy.test.ts` 验证。
- [x] 1.2 更新 `apps/desktop/src/main/maker-ipc/agentBotDuplex.ts`，支持 `status`/`projects` 非量化摘要字段、`resolveQuotedActivity` 超窗口引用活动补入候选集，以及 `publish` 返回 `false` 时不覆写 `activity.conclusion`；通过 `agentBotDuplex.test.ts` 验证。
- [x] 1.3 更新 `apps/desktop/src/main/maker-ipc/agentBotRoutingHistory.ts`，落地显式指向优先与非量化目标连续性/阶段边界路由指令，并通过 `instructionHash` 实现存量判别 checkpoint 的无损规则更新；通过 `agentBotRoutingHistory.test.ts` 验证。

## 2. 项目委派、活动宿主衔接与工具描述

- [x] 2.1 更新 `apps/desktop/src/main/maker-ipc/buddyActivity.ts`，扩大 `listDuplexProjects` 默认返回上限并在已交付项目的 `appendDuplexGoals` 续办中重置新批次 `inputIds`、`parallelReplyToClientId` 与证据分配记录；通过 `buddyActivity.test.ts` 验证。
- [x] 2.2 更新 `apps/desktop/src/main/maker-ipc/register.ts`，接入 `agentBotActivityPolicy.ts`、移除绕过活动会话的 `batch.project` 硬转发捷径、恢复跨重启活动状态与超窗口引用活动解析，并完善 `buddyActivityCallback` 在 Agent Bot 活动内的隔离 `read`/`continue`/`dispatch` 行为；通过 desktop 定向单测与 `typecheck` 验证。
- [x] 2.3 更新 `packages/lizi-mcps/src/xdt-helper/buddy_activity.ts` 工具描述文案，对齐非量化项目会话复用与新开尺子；通过 `pnpm --filter @cindy/mcps test && pnpm --filter @cindy/mcps build` 验证。

## 3. 长期知识库同步与直接验证

- [x] 3.1 更新 `projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md` 与 `projects/cindy/knowledge/index.yml`（新增 `duplex-reuse-policy` 来源引用），反映显式指向优先、非量化阶段边界尺子、非量化上下文信号及活动单元项目决策与批次隔离机制。
- [x] 3.2 在工作树内执行 `pnpm --filter desktop test:unit` 定向测试、`pnpm --filter @cindy/mcps test && pnpm --filter @cindy/mcps build`、`pnpm --filter desktop typecheck` 及 `pnpm check:engineering-guards && pnpm check:test-hygiene && pnpm check:brand-terminology && pnpm check:dev-docs`。
