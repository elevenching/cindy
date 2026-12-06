# ACP 插件执行引擎与插件模型不可约简契约

> **读取时机**：修改 `EngineKind` 分发、ACP 引擎、插件引擎准入/切换/收藏/账号池或插件路由模型之前
> **适用路径**：`packages/maker-core/src/agents/acp/**`、`packages/maker-core/src/types/common.ts`、`packages/device-link/src/modelFavorites.ts`、`apps/desktop/src/main/cindy-brain/pluginHarnesses.ts`、`apps/desktop/src/main/plugin-engine-accounts/**`、`apps/desktop/src/main/maker-ipc/{pluginEngineSessionAdmission,sessionAgentSwitchHandler,pluginEnginesIpc}*`、`apps/desktop/src/shared/{agentKindConversion,pluginEngines,pluginModelPicker}.ts`

- **四引擎穷举**：`EngineKind = AgentKind | 'acp'`。所有引擎分发使用 `matchEngineKind` / `assertNeverEngineKind`，严禁 `else → 'claude-code'` 隐式回落；不支持的入口双向 fail-closed。
- **`acp` 必配 `providerId` 与单账号后缀**：格式为 `acp-plugin:<instance>:<engine>` 或带独立单账号后缀 `~<8 位小写字母数字>`。查基础引擎注册项用 `acpHarnessKeyFromProviderId`（剥离后缀），查独立账号供应商设置用 `pluginEngineKeyFromProviderId`（保留后缀）；缺合法 `acp-plugin:` 前缀必须在准入层拒绝。
- **跨端收藏 wire 兼容特例**：写入 `packages/device-link/src/modelFavorites.ts` 收藏表时，插件引擎 `agent` 固定写 `PLUGIN_ENGINE_FAVORITE_WIRE_AGENT`（`'cc'`），**严禁发 `agent: 'acp'`**（否则旧 Desktop/Mobile 拒绝整张收藏表）；新端凭 `providerId` 中的 `acp-plugin:` 识别。
- **后端单点准入**：绝不信任前端 `hidden` 状态（`hidden` 仅控陈列、不阻准入）；用户关闭任一模型后 `defaultModelAllowed === false`，执行端必须拒绝 `model === 'default'`。
- **身份保留与懒启动**：分隔卡/摘要/反馈/图标全程保留 ACP 身份不回落 Claude；切换至插件引擎采用发送时懒启动，发前检查须优先核对持久化路由；跨账号分享须同时满足 `remoteWorkspace && guestWorkspace`。

## ACP 原生提问

Cindy 在 ACP v1 握手时通过 `clientCapabilities.elicitation.form` 声明会话表单能力。
`elicitation/create` 必须属于当前会话或已登记的子会话。执行器将受支持的文本、布尔、单选及多选字段交给既有提问卡，
选项显示名称映射回协议值。Antigravity 的可选 `qN_other` 字段并入同一道题的自由输入。
有有效答案时返回 `accept`，跳过整份表单时返回 `decline`，停止、断连或撤回时取消等待。
暂不支持的字段和模式返回无效参数，避免提交与原字段类型不符的内容。

旧版 Cindy 未声明该能力，Antigravity 继续使用聊天文字提问。此能力沿用既有提问交互，
无需调整插件清单、安装、批准状态或设备连接协议。
