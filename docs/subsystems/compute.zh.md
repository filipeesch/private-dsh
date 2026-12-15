# Compute

[English](compute.md) | 中文

compute 子系统拥有可供所有插件使用的进程内执行与健康原语，通过 `ctx.workerPool` 与 `ctx.loopHealth` 暴露。两个服务均由 `dsh-base` 挂载，工作都留在 Host 进程内部。

## Worker 线程池

`ctx.workerPool` 基于插件自有的 ESM worker 模块创建命名 Node worker 线程池。插件调用 `pool({ name, entry, size, maxQueue, idleTimeoutMs, taskTimeoutMs, resourceLimits })`，得到带有 `run(handler, input, options)`、`stream(handler, input, options)`、`stats` 与 `dispose()` 的句柄。线程池执行服务级 `maxWorkers` 上限、有界先进先出队列、按 key 的顺序约束、`AbortSignal` 取消以及每个 worker 的内存限制。池句柄归调用上下文所有，并随其销毁。

失败以 `WorkerPoolError` 表示，`code` 为封闭集合：`WORKER_POOL_ABORTED`、`WORKER_POOL_TIMEOUT`、`WORKER_POOL_QUEUE_FULL`、`WORKER_POOL_WORKER_CRASHED`、`WORKER_POOL_OUT_OF_MEMORY`、`WORKER_POOL_HANDLER_FAILED`、`WORKER_POOL_DISPOSED` 与 `WORKER_POOL_INVALID_CONFIG`。`startup` 区分在导入入口前失败与运行时崩溃；处理函数失败会把原始 `code` 与 `message` 复制到 `handlerCode` 与 `handlerMessage`。

流式调用返回每批不超过 `batchSize` 项的批次。worker 持有两个信用额度，在产出下一批之前等待消费者消费一批，从而限制在途内存；取消或超时会终止其 worker，后续调用在全新的 worker 上运行。

## 事件循环健康

`ctx.loopHealth.snapshot()` 返回当前窗口与保留的已关闭窗口，包含事件循环延迟、已用堆内存、RSS 与 major GC 时间。每个窗口报告 `count`、`minMs`、`meanMs`、`p50Ms`、`p90Ms`、`p99Ms`、`maxMs`、`heapUsedBytes`、`rssBytes` 与 `majorGcMs`。关闭 p99 超过 `warnP99Ms` 的窗口时，会向本地日志写入一条警告；销毁后停止采样，`snapshot()` 返回 `undefined`。

## 包地图

- [`worker-pool`](../../packages/compute/worker-pool/README.zh.md)——`ctx.workerPool` 服务与 `WorkerPoolError`。
- [`loop-health`](../../packages/compute/loop-health/README.zh.md)——`ctx.loopHealth` 监控器与窗口类型。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxloophealth--loophealthmonitor"></a>

### `ctx.loopHealth` — `LoopHealthMonitor`

Measure event-loop delay, memory, and major-GC time in rotating windows.

One warning is written to the local log for each closed window whose p99 exceeds `warnP99Ms`. Disposing this service stops sampling, clears the timer, and releases the histogram and GC observer. A platform whose `node:perf_hooks` lacks `monitorEventLoopDelay`, such as the browser preview Worker, leaves the service inactive: it logs one info line and `snapshot()` returns `undefined`.

```ts cordis-catalog
/**
 * Read the current open window and every retained closed window.
 * @returns the sliding view, or undefined after disposal when no window is active.
 */
snapshot(): LoopHealthSnapshot | undefined
```

Source: [`packages/compute/loop-health/src/index.ts`](../../packages/compute/loop-health/src/index.ts)

<a id="ctxworkerpool--workerpoolservice"></a>

### `ctx.workerPool` — `WorkerPoolService`

Coded worker-pool service registering `ctx.workerPool`.

```ts cordis-catalog
/**
 * Create a named pool owned by the calling context.
 * @param options - worker module, size, queue, timeouts, and resource limits.
 * @returns the named pool handle; its workers stop when the calling context disposes.
 */
pool(options: WorkerPoolOptions): WorkerPool
```

Source: [`packages/compute/worker-pool/src/index.ts`](../../packages/compute/worker-pool/src/index.ts)
<!-- END GENERATED cordis-surface -->
