## 1. 统一阶段播报规范

- [x] 1.1 新增共享提示词 `process-narration-prompt.md` 并接入 Claude、Codex、Pi 与 ACP 插件引擎。
- [x] 1.2 验证支持/不支持 ACP `systemPrompt` 能力及超过 8000 字符时的回退，并确认 `/review`、隔离伙伴与访客任务继续隔离。

## 2. ACP 工具元信息透传与共享分类

- [x] 2.1 在 ACP translator、主进程持久化、归一化与渲染 store 中透传 `acpKind` 与 `acpLocations`。
- [x] 2.2 扩展 `toolUseDescriptor`、`workActivityProjection`、`historyWorkLines`、`historyViewRender` 与 `verbAggregator` 识别常用 ACP/Antigravity 工具并传递 `toolCount`。

## 3. 桌面工作组与单条详情排版

- [x] 3.1 修复 `WorkGroupBlock` 嵌套工作组与延迟历史的工具摘要统计，保持运行态折叠与思考行安静样式。
- [x] 3.2 更新 `AgentActionRow` 在 `compactDetails` 下展示「动作 + 简短对象」，支持 ACP 读写预览，并增加结构化「命令 / 参数」与「输出」分区标题及多语言翻译。

## 4. 测试、门禁与收尾

- [x] 4.1 补齐并运行 `maker-shared`、`maker-core`、Desktop、`@cindy/host` 单测与类型检查，以及 i18n、术语、设计色值和测试卫生门禁。
