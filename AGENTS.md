# Cindy 客户端仓：Agent 入口

本仓含 `apps/`（desktop/mobile/harmony/host/cindy-headless/remote-daemon）与共享 `packages/*`（服务端另仓，入口见 [repo-map.md](docs/dev-rules/repo-map.md)）。

## 产品方向

Cindy 是面向大众用户的开源 AI 助手，追求极致体验：用户面前的每一分简单，都由产品在背后承担复杂与匠心。取舍以[产品原则](docs/product-rules/core-product-principles.md)、[设计规范](docs/design-rules/DESIGN.md)与[架构原则](docs/dev-rules/architecture-invariants.md)为准。

## 自动化门禁（以代码与 CI 为准）

- 架构/安全/IPC/动效/inode/Memo/零普通注释：`pnpm check:engineering-guards`
- 单测卫生与性能基线：`pnpm check:test-hygiene`
- SQLite 迁移完整性、CJS、冻结、无 UDF、零注释：`pnpm --filter desktop db:validate`
- Host 通道与设计盘点：`pnpm check:host-channels`、`pnpm check:design-inventory`
- i18n 与术语：`pnpm check:i18n`、`pnpm check:i18n-glossary`、`pnpm check:brand-terminology`
- 改路径前查规则：`pnpm rules:for <路径…>`（[规则索引](docs/dev-rules/rule-index.md)）
- 定向验证与类型检查：`pnpm test:unit:related`、`pnpm --filter <包名> typecheck`、`pnpm check:dev-docs`

## 不可约简的安全红线与协作边界

- 先查 `git status`，不覆盖用户改动；先读代码与测试再动手。
- [手建 worktree](docs/dev-rules/development-workflow.md) 放主检出 `.cindy-worktrees/`。
- 凭证、令牌、授权文件与私钥严禁写入仓库或日志；异常转换与敏感诊断见[工程约定](docs/dev-rules/engineering-conventions.md)。
- 未经用户明确授权，不删除数据、覆盖改动或发布。
- 改高风险面先说明风险或确认：系统提示词、`cindy-updater`/下载器、跨端 wire 协议、SQLite schema/migration、存量插件兼容（漏迁移 = P0）、Pi 原生非退化、日志脱敏白名单。
- 源码与测试零普通注释，靠命名与测试自证，仅留机器/CI 指令（`check:engineering-guards`）。
- 全仓禁「主人」「主仆」「仆人」及 `master`/`your owner`；用 `user`/用户或姓名（`check:brand-terminology`）。
- 集成、推送与收尾按 `task-finish` 和 [`cindy-delivery-closeout`](skills/cindy-delivery-closeout/SKILL.md) 执行。每个提交签署 DCO（`git commit -s`），如实报告未验证项与既有失败。
