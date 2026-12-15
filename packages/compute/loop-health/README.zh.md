---
description: "持续的本地事件循环延迟、堆内存、RSS 与 major GC 监控，使用滚动窗口并在每个慢窗口写入一条本地警告。"
kind: "package-reference"
---

# @deepseek-ai/dsh-loop-health

[English](README.md) | 中文

## 概述

`dsh-loop-health` 提供 `ctx.loopHealth`：一个进程内监控器，在滚动窗口内持续测量事件循环延迟分位数、已用堆内存、常驻内存大小与 major GC 时间。代码可以通过 `snapshot()` 读取当前窗口与近期历史；每个 p99 超过配置阈值的已关闭窗口会向本地日志写入一条警告。它不打开监听，也不向本机之外传输数据；用于无需手动附加性能分析器即可暴露卡顿。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

在 Host profile 中挂载插件；它会自动采样，并已 `unref`，不会阻止进程退出：

```yaml
- id: loop-health
  name: '@deepseek-ai/dsh-loop-health'
  config:
    resolutionMs: 10
    windowMs: 10000
    windowCount: 6
    warnP99Ms: 100
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `resolutionMs` | `10` | 采样分辨率（毫秒） |
| `windowMs` | `10000` | 已关闭窗口长度（毫秒） |
| `windowCount` | `6` | `snapshot().windows` 中保留的已关闭窗口数 |
| `warnP99Ms` | `100` | 每个已关闭窗口写入一条警告的 p99 阈值 |

`snapshot()` 返回当前打开的窗口与保留的已关闭窗口，每个窗口包含 `count`、`minMs`、`meanMs`、`p50Ms`、`p90Ms`、`p99Ms`、`maxMs`、`heapUsedBytes`、`rssBytes` 与 `majorGcMs`。拥有它的上下文销毁后，`snapshot()` 返回 `undefined` 且采样停止。在 `node:perf_hooks` 没有 `monitorEventLoopDelay` 的平台（例如浏览器预览 Worker）上，服务会激活但不采样，只记录一条 info 日志，`snapshot()` 始终返回 `undefined`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部——点击展开</summary>

监控器以 `resolutionMs` 启用 `perf_hooks` 事件循环延迟直方图，观察 `gc` 性能条目以累加 major GC 持续时间，并按 `windowMs` 的 unref 定时器关闭窗口。关闭窗口会重置直方图与 GC 累加器。销毁时清除定时器并禁用直方图与观察器。

</details>

-----

<a id="further-exploration"></a>
## 进一步阅读

- [Compute 子系统](../../../docs/subsystems/compute.zh.md)——`LoopHealthWindow`、`LoopHealthSnapshot` 与 `ctx.loopHealth` API。
- [Worker 线程池](../worker-pool/README.zh.md)——把 CPU 密集型工作移出主线程。

-----

<a id="model-experience"></a>
## 模型体验

无，因为监控器只提供本地测量值，不暴露工具、提示词段落或任何模型可见文本。

#### KV 缓存影响

无；读数不会改变模型提供商请求。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- 测量仅限进程内且保存在内存中；读数不会跨重启持久化，也不会通过网络导出。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
