# maker-core 与 Agent 行为边界

> **读取时机**：修改 `packages/maker-core/**` 或进入模型 system 段的提示词之前
> **适用路径**：`packages/maker-core/**`、`apps/desktop/src/main/maker-host/*prompt*.md`

确定性流程与权限边界由代码保证，模型只做需要推理的决策；修改进入 system 段的提示词须核对 prompt cache 稳定性并先向用户说明风险。

**提示词称谓规范**：进入模型上下文的系统提示词、渠道／来源说明、引用／话题背景与工具描述中，用户输入统一使用 `user` / `用户` 或直呼姓名，严禁使用「主人」「主仆」「仆人」以及 `master` / `your owner` / `my owner` 等主仆关系措辞（由 `pnpm check:brand-terminology` 门禁阻断）。

**后台命令状态**：本机 Claude Code 的后台命令以会话任务快照为准，不依赖开始、结束事件成对到达。后台工作监听将状态同步到 Agent Island 和 Node Host 活动追踪器，因此本机、远程控制端和手机任务列表一致显示运行中；SSH 远程工作区尚未接入。

**Codex 原生审批策略**：线程级 `auto_review.policy` 只覆盖核验过的版本，保留原生租户策略优先权及用户／项目自定义策略，不修改 sandbox、审批者或用户配置。未知版本保留原生策略；升级打包版本时用 `native-auto-review-policy.test.ts` 检查版本表（Codex 0.174.0、0.175.0、0.177.1、0.177.3、0.177.4 已核验，复用 0.153.4 的租户策略）。0.177.1、0.177.3 与 0.153.4 的原生 reviewer 请求中，默认租户策略段逐字节一致（含段落边界空白，SHA-256 `5511e690e4dd77e56ce8c7f7d2bbe913f4c2564b9a55627d27a46805fcc28e35`）。

**重复工具调用复核**：辅助模型在后台复核，Agent 不暂停；模型回答 STOP 时中断，CONTINUE 时给予 20 次普通结果的宽限。复核缺席、无候选、失败、超时或回答无效时，仅当调度工具连续四次以相同参数收到相同的结构化 `INVALID_ARGS` 拒绝才中断；成功轮询、截图与可恢复错误仍有宽限。每个 turn 最多复核三次（Claude Code 子代理共享），用尽后按复核缺席处理，硬上限仍有效。日志 `outcome` 记录模型判断、失败或跳过原因，`decision` 记录守卫动作。

**记忆索引与缓存**：Claude Code 的记忆索引快照由 `MakerMemoryManager.getPromptIndex` 生成，账号级在前、项目在后，置于逐轮用户提示词之前。作用域和索引规则见 [Cindy 记忆](../product-rules/cindy-memory.md)。

**同轮插话**：共享 `Session.steer` 仅在交给原生 handle 的普通输入末尾追加固定上下文说明；提醒模型同时考虑原请求与新增内容，替换要求时以新要求为准。不改 system prompt、显示／落库原文、来源、授权或审核意图（审核使用追加前的 `AUTO_REVIEW_SOURCE_CONTENT`）；普通排队发送、原生斜杠命令、空输入和宿主内部控制信号保持原样。

**普通提问入口**：2026-12 起 Claude 的 `ask_user_question_async` 在 `tools/list` 带 `_meta['anthropic/alwaysLoad']: true`（API `defer_loading: false`），本机 SDK MCP 与 SSH HTTP bridge 共用入口，首轮直接可见；其余 MCP 工具（含 `manage_user_questions`）仍按需加载。原因：2026-11-06 将 ENABLE_TOOL_SEARCH 从 auto 改为 true 后，异步提问藏在搜索后，原生同步提问仍完整可见。本机 2026-11-16 至 2026-12-05 记录同步提问 125 次、异步不到 10 次；其中 2026-11-30 至 2026-12-05 有 4 张同步卡等待超过 30 分钟、合计 16.5 小时，另有 2 张未答；同步等待还会让其他任务发来的消息排队。77% 同步卡带推荐选项，60% 属于 PR 推送、合并、草稿等行动确认。默认异步提问，只有开始工作前需要澄清用户最新请求才用同步提问；征求推送、发布等行动许可时完成独立工作后结束本轮，等待回答再执行。选择标准仅写在工具说明中，不改系统提示词，不替代工具权限弹窗或计划审批。Pi 直接注册同名工具并共用说明；Codex 保留原生提问入口。

## 个人指令与进度

普通任务、自动化和项目伙伴统一由宿主在启动时提供所属账号的个人指令。任务上下文单独组装，自动化和跨任务交接入口不再预先拼入个人指令。隔离伙伴、审阅、学习和协同执行成员使用各自的专属上下文。长时间交互任务在有实质进展或阻塞时说明，后台及内部交接遵循各自的报告约定。

## Codex 关闭帧后的传输回退

若同一有标识的订阅 thread 在短时间内两次发送完全相同、至少 8 MiB 的整段 WebSocket 请求，
且两次均在产生模型输出或收到明确错误前收到上游关闭帧，本机代理仅拒绝下一次该 thread 的 upgrade，
由 Codex 使用已有 HTTPS 回退。具有明确鉴权、策略、限流或超限含义的关闭码保留原处理。
这项保护只改变传输，保留原历史与输入，不启动额外请求。关闭诊断只记数值关闭码、
实际请求字节和耗时，不记关闭原因原文或请求正文。
普通 timeout、纯文本大历史和网络失败
不得进入这套压缩，也不得进入自动续跑死循环。`status` / `account_usage` 是传输层或用量
心跳，不得刷新 Session 零事件看门狗或 Codex upstream-idle 计时。`text` / `thinking`
只有包含实质文字才刷新；仅空白、Unicode 格式字符或控制字符不算进展，原事件仍无损传递。
这两类超时与
`codex_reconnect_stalled` 同类，进入 interrupted-turn 自动续跑；自动续跑对这三类
**只发 CONTINUE 指令，绝不克隆原始用户 prompt**（turn 已被 accept，克隆会重放已执行的
工具副作用）。Claude rewind / cancellation bridge 的 `/compact` 位于真实用户输入之前，
Claude idle 超时使用 `bridge_upstream_response_idle_timeout`；共享 Session stall 同步查询
handle 的只读 `isPreparingUserTurn()`，使用 `bridge_turn_no_event_timeout`。两者不进入
该自动续跑白名单；查询复用 Claude 唯一的 `bridgeStateActive()`，包含 compact result 后
到下一 SDK 消息前的间隙，不新增桥接状态。保持既有
清队列、保留重建目标与人工重试行为，不能对尚未执行的用户输入发送 CONTINUE。
引用内容解析等异步准备仍属于未派发态；完成后复核 active 身份，再在真正调用 send 前
标记 sendStarted，迟到的准备结果不得发送或修改已经交给 replacement 的项。
自动 CONTINUE 保留原请求的 Plan 与权限选项；超时恢复不等于 ExitPlanMode 批准，
不得强制 planMode=false。若原计划已批准后执行失败，缺少可靠的审批周期记录时仍保守
保留原 Plan 选项，可能重新进入计划模式；不为避免重入新增审批状态。人工 Retry 沿用
既有合成 UI 动作策略。Codex 重连超时后的人工继续即使尚无助手消息也只发 CONTINUE，并保留原 Plan 与权限选项。
