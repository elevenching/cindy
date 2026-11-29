## ADDED Requirements

### Requirement: 从嵌入工作空间网页打开网站

桌面宿主 SHALL 将真实用户点击的 HTTP 或 HTTPS 新页签链接转交 Cindy 的浏览器页签，保留工作空间网页。

#### Scenario: 用户打开连接网站

- **WHEN** 用户从右栏的工作空间网页点击一个 HTTP 或 HTTPS 新页签链接
- **THEN** 当前会话打开独立 Cindy 浏览器页签，工作空间网页保持原状

#### Scenario: 网页脚本或非网页地址

- **WHEN** 脚本模拟点击、直接触发弹窗，或链接不使用 HTTP 或 HTTPS
- **THEN** 宿主不创建浏览器页签
