# agent-bot-full-duplex Specification

## Purpose
TBD - created by archiving change agent-bot-full-duplex. Update Purpose after archive.

## Requirements

### Requirement: 独立的 Agent Bot 创建与即时收件

Cindy Desktop SHALL 在新建 Bot 入口提供默认启用双全工工作模式的新类型，并保留现有 Cindy Bot 的工作方式。Agent Bot 主私聊 SHALL 持久受理输入，独立于运行的活动和系统等待。

#### Scenario: 系统等待中发出新消息

- **WHEN** 当前 Bot 正在处理上下文压缩、模型切换或连接重建，主人提交新消息
- **THEN** 该输入立即持久受理并整条出现，系统恢复后按顺序送交判别

### Requirement: 结构化判别与活动归属

Cindy SHALL 通过受限模型判别将每条新输入交给已有活动、新问答活动或新项目活动。判别不发布正文，不访问活动工具。活动仅接收所绑定的相关输入和必要的已提交依据。

#### Scenario: 连发补充与独立工作

- **WHEN** 主人为在途项目补充要求，同时另问一件独立事项
- **THEN** 补充进入原活动，独立问题可先完整回答，各自保留来源与状态

#### Scenario: 纠正正在处理的归属

- **WHEN** 主人发新消息说明上一条应交给原活动
- **THEN** 判别可按该指令修正尚未提交的处理，已提交内容保留，并以新的消息继续原活动

### Requirement: 完整发布与项目回执

Agent Bot SHALL 把答复整条追加到共享时间线，已提交答复保持原文。工作区任务 SHALL 使用现有项目派发和批准入口，确切回执及后台结果归属于原活动。

#### Scenario: 草稿前后收到补充

- **WHEN** 活动在答复发布前收到并入该活动的补充，随后又收到发出后的补充
- **THEN** 前者参与当前完整答复，后者产生下一条答复，刷新后顺序、完整性和任务归属保持
