## Why

Buildr 的连接列表需要把用户主动点开的站点交给 Cindy 浏览器页签，保留当前插件页面。

## What Changes

经工作空间网页的隔离预加载识别可信的新标签链接点击，由宿主校验后转交现有浏览器页签。

## Capabilities

### Modified Capabilities

- `workspace-plugin-page` 增加主动点击外链的行为。

## Impact

Cindy 桌面工作空间网页、隔离预加载和右栏浏览器；不涉及 Buildr Web 服务发布。
