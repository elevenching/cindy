# 仓库结构与核心入口速查

> **读取时机**：首次定位模块归属、跨端入口或不确定改动影响面之前
> **适用路径**：按主题

## 应用层（`apps/`）

- `apps/desktop`：Electron 桌面主应用。`src/main/` 为主进程（IPC、本地 SQLite `localDb/`、插件宿主、Agent/Orca 运行时、Device Link），`src/preload/` 为受控 bridge，`src/renderer/` 为 React UI，`src/shared/` 为主/渲染共享类型；`native/` 含 macOS/Windows/Linux 原生模块（`agent-island`、`desktop-widgets`、`menubar`、`remote-desktop` 等）。
- `apps/mobile`：React Native / Expo 移动端应用。`app/` 为路由页面，`src/session/` 为首页/对话/消息渲染，`src/components/` 为通用 UI，`src/theme/tokens.ts` 为语义 token 与动效常量，`src/device-link/` 为跨设备连接。
- `apps/harmony`：原生鸿蒙手机控制端（Stage / ArkUI，`ets/pages` 为页面，`ets/services/workspace.js` 为账号与 Device Link 生命周期；入口与构建见 `apps/harmony/AGENTS.md` 与 [harmony-development.md](harmony-development.md)）。
- `apps/host`：无头 Node Host 启动器，与 Desktop 共用 `*Core.ts` 业务主体（会话控制、任务与设备桥接）；修改共享主体端口时须同步更新。
- `apps/cindy-headless`：无头 CLI / 自动运行入口。
- `apps/remote-daemon`：远端守护进程。
- `apps/web`：Web 端界面；`apps/*-bin` 为随包分发的受控工具链封装包。

## 核心共享包（`packages/`）

- `packages/maker-core`：Agent 运行核心（内置引擎、Pi / ACP harness、工具与权限）。
- `packages/maker-shared`：跨 Desktop / Mobile / Host 共享的领域逻辑与纯函数（如 `liveTaskPriority.ts`、`mobileHome.ts`、`sessionActivity.ts`、`orcaTeam.ts`）。
- `packages/maker-scheduler`：定时任务与调度核心。
- `packages/model-providers`、`packages/model-compat`：模型供应商适配、能力表与兼容层（含 `anthropic-*-bridge`、`responses-*-bridge`）。
- `packages/device-link*`、`packages/agent-net*`：跨设备加密互联、协议与中转（含 `device-link-relay`）。
- `packages/design-tokens`：跨端设计 Token 正本（Desktop CSS 变量与 Mobile TS token 由本包驱动）。
- `packages/lizi-mcps`、`packages/lizi-im`、`packages/plugin-protocol`：内置 MCP 服务、IM 渠道适配与插件清单/协议定义。
- `packages/voice-input-core`：语音识别与转写精修核心。

## 高频跨模块关键入口

- **双启动器会话控制**：共享服务 `apps/desktop/src/main/maker-ipc/sessionControlService.ts`，分别由 Desktop（`apps/desktop/src/main/maker-ipc/register.ts`）与 Node Host（`apps/host/src/agent/session-control.ts`）装配。
- **Inbox / 首页会话分组真源**：`packages/maker-shared/src/liveTaskPriority.ts` 与 `packages/maker-shared/src/mobileHome.ts`，Desktop 侧栏与 Mobile `apps/mobile/src/session/HomeSurface.tsx` 共用。
- **Orca Worker 注意力状态**：`apps/desktop/src/renderer/features/cc-agent/lib/workerAttentionStore.ts`。
- **机械门禁与规则检索**：`scripts/check-engineering-guards.mjs`、`scripts/check-test-hygiene.mjs`、`scripts/rule-index.mjs`（`pnpm rules:for <路径…>`）。

## 本机伙伴入口

| 用户行为 | 生产入口 | 验证 |
| --- | --- | --- |
| 本机伙伴私聊与执行任务 | 普通伙伴回归官方 `send_to_session`、官方 `hand-off` 技能与轻量回执；派发模型、附件转发、问题卡和交付后归档挂在官方入口。Agent Bot 活动继续使用 [伙伴活动](../../apps/desktop/src/main/maker-ipc/buddyActivity.ts) 与双全工通道。 | [伙伴交接运行时](../../apps/desktop/src/main/maker-ipc/__tests__/buddyHandoffRuntime.test.ts)、[伙伴活动与 Agent Bot 回归](../../apps/desktop/src/main/maker-ipc/__tests__/buddyActivity.test.ts)、[Agent Bot 双全工](../../apps/desktop/src/main/maker-ipc/__tests__/agentBotDuplex.test.ts) |
| Agent Bot 双全工私聊 | [Agent Bot 的产品结构](../../projects/cindy/knowledge/docs/architecture/agent-bot-full-duplex.md) 说明五项产品结构（模型、助手规则、目标、任务、其他工具与技能）、主聊同轮回复与管理动作、工作目录归属、真实回执、任务内对话与收尾归档闭环。[创建入口](../../apps/desktop/src/renderer/features/bots/BotCreateMenu.tsx) 创建独立 Bot 类型。[Agent Bot 调度器](../../apps/desktop/src/main/maker-ipc/agentBotDuplex.ts) 管理持续收件和异步派发。[主聊直连](../../apps/desktop/src/main/maker-ipc/agentBotDirect.ts) 定义提示词与回执语义，[助手规则模块](../../apps/desktop/src/main/maker-ipc/agent-bot-rules/index.ts) 单源维护规则块、动作契约摘要、事件契约与自动指令哈希，[主聊原子工具](../../apps/desktop/src/main/maker-ipc/agentBotMainChatTools.ts) 校验并暂存同轮管理动作，[判别会话](../../apps/desktop/src/main/maker-ipc/agentBotRoutingHistory.ts) 管理增量上下文与协议分层。[收尾与归档](../../apps/desktop/src/main/maker-ipc/agentBotActivityCloseout.ts) 与[生命周期协调](../../apps/desktop/src/main/maker-ipc/agentBotLifecycle.ts) 维护收尾技能探测、归档前置条件、受保护会话保留与回执校正。[目标详情](../../apps/desktop/src/renderer/features/bots/AgentBotActivityHeader.tsx) 与[进度展示](../../apps/desktop/src/renderer/features/bots/AgentBotActivityWorkspace.tsx) 呈现收尾和归档状态。活动的执行会话由[持久的伙伴活动](../../apps/desktop/src/main/maker-ipc/buddyActivity.ts)保存目标来源及回执，[检查点校验](../../apps/desktop/src/main/maker-ipc/botTaskCoordination.ts)确认执行修订、所属活动会话与归档状态，[伙伴活动终态](../../apps/desktop/src/main/maker-ipc/agentBotNativeTurn.ts)按确切原生输入对账。 | [活动和发布竞态](../../apps/desktop/src/main/maker-ipc/__tests__/agentBotDuplex.test.ts)、[主聊原子工具](../../apps/desktop/src/main/maker-ipc/__tests__/agentBotMainChatTools.test.ts)、[会话复用与新开策略](../../apps/desktop/src/main/maker-ipc/__tests__/agentBotActivityPolicy.test.ts)、[Bot 类型持久读取](../../apps/desktop/src/main/localDb/ipc/__tests__/botCanonicalSession.test.ts) |
