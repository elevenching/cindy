## Why

从伙伴正文或草稿打开工作台任务时，网页虽显示任务，当前 Buildr 页签却未收到定位请求。

## What Changes

本机任务链接在所属会话中复用已批准的同源插件实例。保留现有网页链接与显式外部浏览器打开方式。

## Capabilities

### Modified Capabilities

- `workspace-plugin-page`：识别工作台任务并定位到插件页签。

## Impact

涉及桌面消息点击、输入框、右侧栏插件页与工作台定位路由。
