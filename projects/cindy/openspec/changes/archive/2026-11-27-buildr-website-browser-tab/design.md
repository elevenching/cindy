## Context

Buildr 已提供标准链接。在 Cindy 中这些链接触发的原始弹窗被拒绝。

## Goals / Non-Goals

打开独立 Cindy 浏览器页签，保留当前 Buildr 页面和隔离。独立浏览器中的 Buildr 使用原有行为。

## Decisions

隔离预加载只观察顶层文档的真实链接点击。Main 核对访客、精确已批准来源和 HTTP(S) 目标，不开放通用网页 API。沿用现有右栏浏览器入口和当前会话路由。
