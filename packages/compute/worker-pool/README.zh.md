---
description: "可被插件使用的 worker 线程池：基于插件自有 ESM worker 模块，支持有界 worker、队列上限、AbortSignal 取消、超时、内存限制、顺序约束、流式批处理与类型化错误。"
kind: "package-reference"
---

# @deepseek-ai/dsh-worker-pool

[English](README.md) | 中文

## 概述

`dsh-worker-pool` 提供 `ctx.workerPool` 服务，让插件把 CPU 密集型工作交给一小批有界的 Node worker 线程。插件只需传入自有 ESM worker 模块的文件 URL，其具名导出即处理函数，无需在 Host 注册代码或全局回调。调用支持 `AbortSignal` 取消、单次与空闲超时、有界队列、内存限制、按 key 的顺序约束、带背压的流式批处理，以及封闭的错误分类。worker 只存在于 Host 进程内，不打开任何网络监听。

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

注入 `workerPool`（可选时通过 `ctx.get('workerPool')` 读取），然后基于插件的 worker 模块创建命名池：

```ts ignore-check
const pool = ctx.workerPool.pool({
  name: 'my-plugin',
  entry: new URL('./worker.js', import.meta.url),
  size: 1,
  maxQueue: 16,
  idleTimeoutMs: 30_000,
  taskTimeoutMs: 60_000,
})
const total = await pool.run<number>('sumBatch', { numbers: [1, 2, 3] })
for await (const batch of pool.stream<number>('range', { count: 100 }, { batchSize: 25 })) {
  // consume each batch of at most 25 items
}
```

worker 模块以传给 `run` 与 `stream` 的处理函数名导出普通函数（流使用可迭代对象或异步可迭代对象）。池归属于调用上下文：该上下文销毁时会终止其 worker，并以 `WORKER_POOL_DISPOSED` 拒绝所有待处理调用。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxWorkers` | `8` | 所有存活池可保留的 worker 总数上限 |
| `defaultPoolSize` | `1` | 未指定 `size` 时的默认 worker 数 |
| `defaultMaxQueue` | `32` | 未指定 `maxQueue` 时的默认待处理调用上限 |
| `defaultIdleTimeoutMs` | `30000` | 未使用 worker 的默认空闲退出时间 |
| `defaultTaskTimeoutMs` | `60000` | 默认单次调用超时 |
| `maxOldGenerationSizeMb` | `256` | 每个 worker 默认老生代堆上限 |

池选项可以调低 `size`、队列、超时与 `resourceLimits`；所有池的 size 之和不能超过 `maxWorkers`。非法值会抛出带 `WORKER_POOL_INVALID_CONFIG` 代码并点名字段的 `WorkerPoolError`。每次调用失败都带有稳定代码：`WORKER_POOL_ABORTED`、`WORKER_POOL_TIMEOUT`、`WORKER_POOL_QUEUE_FULL`、`WORKER_POOL_WORKER_CRASHED`、`WORKER_POOL_OUT_OF_MEMORY`、`WORKER_POOL_HANDLER_FAILED` 或 `WORKER_POOL_DISPOSED`。启动失败带有 `startup: true`；处理函数失败在 `handlerCode`、`handlerMessage` 与 `cause` 中保留原始代码与消息。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部——点击展开</summary>

### 调度与背压

每个 worker 由生成的 data-URL 垫片包装：它导入插件的 worker 入口、宣告就绪并分派具名处理函数。源码 `.ts` 入口会在 worker 内注册仓库的 tsx 加载器；构建后的 `.js` 与 `.cjs` 入口直接在普通 Node 下运行。每个池最多启动 `size` 个 worker，并在 worker 终止或崩溃后按需替换。流式调用使用两个批次的信用窗口：worker 在产出下一批前等待消费者确认，因此慢消费者会限制在途内存。

### 归属与顺序

调用进入每个池的一条先进先出队列；只有队首没有被具有相同 `key` 的运行中调用阻塞时才会开始，从而保持提交顺序。取消、超时与销毁会终止正在运行的 worker 并拒绝该次调用，随后下一个排队调用在全新的 worker 上继续。空闲 worker 在 `idleTimeoutMs` 后退出。

</details>

-----

<a id="further-exploration"></a>
## 进一步阅读

- [Compute 子系统](../../../docs/subsystems/compute.zh.md)——`WorkerPoolError`、`Config` 与 `ctx.workerPool` API。
- [事件循环健康监控](../loop-health/README.zh.md)——本地事件循环延迟与内存诊断。

-----

<a id="model-experience"></a>
## 模型体验

无，因为线程池只在 worker 线程上运行插件自有的处理函数，不暴露工具、提示词段落或任何模型可见文本。

#### KV 缓存影响

无；worker 调用不会改变模型提供商请求。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- 被取消或超时的流会终止其 worker，而不是协作式取消；线程上已执行的在途工作会被丢弃。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
