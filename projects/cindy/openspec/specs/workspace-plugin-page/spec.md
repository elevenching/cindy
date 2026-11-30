# workspace-plugin-page Specification

## Purpose
定义 Cindy 桌面中 Buildr 工作空间网页在左栏与右栏的双入口、已登记工作空间复用、无工作空间本机对话与伙伴首页回退及实例隔离，以及外链转交行为。

## Requirements

### Requirement: 桌面 Buildr 双入口

Cindy 桌面 SHALL 为已启用的 Buildr 插件提供左栏独立主页面和右栏首个添加面板入口，均显示 Buildr 正式网页。

#### Scenario: 从左栏打开

- **WHEN** 用户点击「新建」下方的 Buildr
- **THEN** 打开独立主页面，进入独立 Buildr 首页

#### Scenario: 从右栏打开

- **WHEN** 用户点击右栏「添加面板」第一项 Buildr
- **THEN** 打开或聚焦当前工作空间的 Buildr 页签

### Requirement: 右栏按工作空间复用

Cindy 桌面 SHALL 使用 Buildr 的已登记工作空间身份区分并复用已关联工作空间的右栏页面；对于未关联 Buildr 工作空间的本机对话、项目草稿与伙伴主对话，打开 Buildr 工作空间首页并为各自保持独立网页实例。

#### Scenario: 同一工作空间

- **WHEN** 用户切到同一工作空间的另一会话，包括归属该空间的 worktree
- **THEN** 右栏复用原 Buildr 页面实例

#### Scenario: 跨工作空间

- **WHEN** 用户切到不同工作空间并随后返回
- **THEN** 右栏展示相应工作空间，返回时恢复原页面状态

#### Scenario: 在 Buildr 内改变工作空间或页面

- **WHEN** 用户在已打开的 Buildr 页签内切换工作空间或页面，随后切走会话并返回
- **THEN** 恢复用户离开时的同一个网页实例，保留其手选工作空间及页面

#### Scenario: 本机非工作空间对话或伙伴打开首页

- **WHEN** 本机普通对话、未登记为 Buildr 工作空间的本机目录会话或本机项目草稿，以及本机伙伴主对话打开右栏 Buildr，且插件未在该目录被禁用
- **THEN** 右栏打开 Buildr 工作空间首页并为该伙伴或会话保持独立网页实例；会话切换保留其页面导航状态，同一非工作空间目录下的不同会话互不串用实例，关闭某对话/伙伴的 Buildr 页签后释放其对应实例并在重开时回到首页

#### Scenario: 无匹配工作空间

- **WHEN** 会话为 SSH 或 Device Link 远程会话、未知或已删除会话，或插件在当前工作目录已被显式禁用导致无法关联本机工作空间
- **THEN** 右栏不回退打开本机工作空间首页，保持当前无法关联或不可用状态

#### Scenario: 新建会话选中项目

- **WHEN** 新建会话选中本机项目且 Buildr 右栏页签已打开
- **THEN** 恢复该工作空间上次页面，并在发送后继续使用该实例

### Requirement: 从嵌入工作空间网页打开网站

桌面宿主 SHALL 将真实用户点击的 HTTP 或 HTTPS 新页签链接转交 Cindy 的浏览器页签，保留工作空间网页。

#### Scenario: 用户打开连接网站

- **WHEN** 用户从右栏的工作空间网页点击一个 HTTP 或 HTTPS 新页签链接
- **THEN** 当前会话打开独立 Cindy 浏览器页签，工作空间网页保持原状

#### Scenario: 网页脚本或非网页地址

- **WHEN** 脚本模拟点击、直接触发弹窗，或链接不使用 HTTP 或 HTTPS
- **THEN** 宿主不创建浏览器页签
