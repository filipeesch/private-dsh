---
description: "compute 组地图：可供插件使用的 worker 线程池，以及用于本地诊断的持续事件循环健康监控。"
kind: "package-group"
---

# compute/

[English](README.md) | 中文

## 概述

compute 组提供进程内的执行与健康原语，让插件无需访问 Host 私有接口即可使用。`dsh-worker-pool` 把 CPU 密集型工作放到有界的 worker 线程上执行，支持取消、资源上限、顺序约束与类型化失败。`dsh-loop-health` 在滚动窗口内测量事件循环延迟、堆内存、RSS 与 major GC 时间，并在慢窗口发生时向本地日志写入警告。两个包都不会打开网络监听，也不会向本机之外发送数据。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

| 包 | 职责 | ctx 键 |
|---|---|---|
| [`worker-pool`](worker-pool/README.zh.md) | 基于插件自有 worker 模块的有界 worker 线程池 | `ctx.workerPool` |
| [`loop-health`](loop-health/README.zh.md) | 滚动的事件循环延迟、内存与 major GC 监控器 | `ctx.loopHealth` |

-----

<a id="related-documentation"></a>
## 相关文档

- [Compute 子系统](../../docs/subsystems/compute.zh.md)——worker-pool 与 loop-health 的类型、API 与服务行为。
- [架构包地图](../../docs/architecture.zh.md)——包分组与扩展点。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
