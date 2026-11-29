## ADDED Requirements

### Requirement: 桌面 Buildr 双入口

Cindy 桌面 SHALL 为已启用的 Buildr 插件提供左栏独立主页面和右栏首个添加面板入口，均显示 Buildr 正式网页。

#### Scenario: 从左栏打开

- **WHEN** 用户点击「新建」下方的 Buildr
- **THEN** 打开独立主页面，进入独立 Buildr 首页

#### Scenario: 从右栏打开

- **WHEN** 用户点击右栏「添加面板」第一项 Buildr
- **THEN** 打开或聚焦当前工作空间的 Buildr 页签

### Requirement: 右栏按工作空间复用

Cindy 桌面 SHALL 使用 Buildr 的已登记工作空间身份区分 Buildr 右栏页面，保持同空间切换会话时的页面状态。

#### Scenario: 同一工作空间

- **WHEN** 用户切到同一工作空间的另一会话，包括归属该空间的 worktree
- **THEN** 右栏复用原 Buildr 页面实例

#### Scenario: 跨工作空间

- **WHEN** 用户切到不同工作空间并随后返回
- **THEN** 右栏展示相应工作空间，返回时恢复原页面状态

#### Scenario: 在 Buildr 内改变工作空间或页面

- **WHEN** 用户在已打开的 Buildr 页签内切换工作空间或页面，随后切走会话并返回
- **THEN** 恢复用户离开时的同一个网页实例，保留其手选工作空间及页面

#### Scenario: 无匹配工作空间

- **WHEN** 无法确认会话所属 Buildr 工作空间
- **THEN** 右栏显示当前无法关联的状态

#### Scenario: 新建会话选中项目

- **WHEN** 新建会话选中本机项目且 Buildr 右栏页签已打开
- **THEN** 恢复该工作空间上次页面，并在发送后继续使用该实例
