# 开发工作流与文档治理

> **读取时机**：新建 worktree（含对照检出）、worktree 会话开发、准备提交/直推或修改规则文档之前
> **适用路径**：`AGENTS.md`、`{apps,packages}/**/AGENTS.md`、`REVIEW.md`、`docs/dev-rules/**`、`scripts/rule-index.mjs`

- 手动新建 worktree（含验收用的 baseline/candidate）只放 `<主检出>/.cindy-worktrees/<任务短名>`，禁止使用平行目录、`~/Library`、系统临时目录或嵌套在其他 linked worktree 内。复用已有任务 worktree，用完用 `git worktree remove` 清理，保留活跃会话目录和带 `.worktree-keep` 的目录。启用自动清理后，Cindy 可回收闲置达阈值、干净且无保护的 worktree，前提是已合入或无未推送提交。需长期保留的放 `.worktree-keep`。
- 规则触发写在规则文档开头引用块（`读取时机`/`适用路径`），跑 `pnpm rules:index` 生成索引，不往根 `AGENTS.md` 堆条目；能机判的规则直接写代码/CI 门禁而非散文。

## 按交付目标选择基线

| 目标 | 开工与交付方式 |
| --- | --- |
| 个人仓日常开发 | 核实本机 `dev` 跟踪 `origin/dev`，且 `origin` 是 `elevenching/cindy`。新任务从本机 `dev` 创建独立 worktree。用户授权收尾或交付且未指定其他目标时，验证后直接集成到本机 `dev`，再按下一行同步个人远端。 |
| 同步个人远端 | 日常「收尾」「交付」默认把已交付的 `dev` 普通推送到 `origin/dev`。推送前核对完整待推范围与远端漂移，只能快进时推送，禁止强推、merge commit 或改写远端历史；待推范围含其他任务或未获授权的本机提交时先核实归属，无法确认就暂停推送。推送后回读 `origin/dev` 与 `dev` 同一提交。官方 `upstream` 与 PR 不在默认范围。 |
| 个人仓 PR | 用户明确要求创建时，核对个人仓及指定目标分支，再按该仓实际设置办理。 |
| 官方贡献 | 从已核实的官方 `makecindy/cindy:main` 创建独立贡献分支。用户授权发布时，走[官方贡献流程](../../CONTRIBUTING.md)，目标为官方 `main`。PR 默认 squash 合并，是否已合入以平台回读为准。 |

个人仓收尾前读取 [Cindy 交付与资源收尾](../../skills/cindy-delivery-closeout/SKILL.md)。默认收尾包含 `origin/dev` 同步；推送受阻时保留成果并说明原因与剩余范围。技术阻塞或验证失败时保留候选，按原目标处理。同步官方代码到个人 `dev` 使用[官方同步流程](../../skills/sync-cindy-dev/SKILL.md)及该次同步的授权。

每个提交按根规则签署 DCO。如实报告未验证项或既有失败，禁止通过 skip 或弱化断言制造通过。
