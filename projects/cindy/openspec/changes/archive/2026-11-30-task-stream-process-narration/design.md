## Context

桌面端普通任务已具备「阶段文字 ↔ 折叠工作组」与完成态折叠外壳，但存在四处断层：仅 Codex 原生提示词引导回合间开场白；ACP 插件引擎不接入 Cindy 系统提示词且 `acpKind` / `acpLocations` 未进入持久化与工具描述；`compactDetails` 模式隐藏了展开后的简短对象；单条命令/通用工具详情缺少结构化标题与命令提取。

## Goals / Non-Goals

- Goals：统一四类执行器的阶段进展播报与语言对齐；消除插件引擎「调用 N 个工具 / ✓ 调用」退化；展开工具组显示「动作 + 简短对象」；展开单条详情显示结构化「命令 / 参数」与「输出」；补齐嵌套与延迟工作组摘要。
- Non-Goals：不修改伙伴私聊、群聊、手机端、权限策略，不打破 `/review`、隔离伙伴和跨账号访客隔离。

## Decisions

1. **单份通用播报规范**：新增 `process-narration-prompt.md`，经 `runtimeConfigsCore.ts` 注入内置三引擎，经 `acpHostCore.ts` 的 `runtimeConfig.systemPrompt` 注入 `AcpAgent`，在支持 `sessionCapabilities.systemPrompt` 时拼在用户个性化提示词之前（超出 8000 字符软上限或引擎不支持时自动回退至新会话首轮 briefing）。
2. **ACP 工具分类与元数据透传**：`translator.ts` 在 `kind`/`locations` 补全时发更新，`messagePersistBroadcaster.ts` 与 `messageNormalize.ts` / `makerChatStore.ts` 保留可选 `acpKind` 与 `acpLocations`；`toolUseDescriptor.ts` 与 `verbAggregator.ts` 优先识别常见 ACP 工具名并用 `acpKind` 兜底。
3. **渐进式三层桌面展示**：`WorkGroupBlock.tsx` 递归收集嵌套组与 `deferred.toolCount` 的工具摘要，保持未展开极简、思考行安静收起；`AgentActionRow.tsx` 在 `compactDetails` 下显示动作与简短对象，抑制冗余次行长命令，并在单条详情卡中按语义 token 渲染「命令 / 参数」与「输出」分区。

## Risks / Trade-offs

- 修改系统提示词及开放插件引擎接收非隔离提示词属于核心行为调整；将提示词收敛为独立文件可降低后续同步官方主干的合并成本。
- 个别底层模型内部思考仍可能偶发非目标语言，但主消息流已有规范的阶段进展正文兜底。
