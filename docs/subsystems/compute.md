# Compute

English | [中文](compute.zh.md)

The compute subsystem owns process-local execution and health primitives available to every plugin through `ctx.workerPool` and `ctx.loopHealth`. Both services are mounted by `dsh-base` and keep their work inside the Host process.

## Worker pool

`ctx.workerPool` creates named pools of Node worker threads over a plugin's own ESM worker module. A plugin requests `pool({ name, entry, size, maxQueue, idleTimeoutMs, taskTimeoutMs, resourceLimits })` and receives a handle with `run(handler, input, options)`, `stream(handler, input, options)`, `stats`, and `dispose()`. The pool enforces the service-wide `maxWorkers` ceiling, a bounded FIFO queue, per-key ordering, cancellation through `AbortSignal`, and per-worker memory limits. The pool handle is owned by the calling context and is disposed with it.

Failures are `WorkerPoolError` values with a closed `code`: `WORKER_POOL_ABORTED`, `WORKER_POOL_TIMEOUT`, `WORKER_POOL_QUEUE_FULL`, `WORKER_POOL_WORKER_CRASHED`, `WORKER_POOL_OUT_OF_MEMORY`, `WORKER_POOL_HANDLER_FAILED`, `WORKER_POOL_DISPOSED`, and `WORKER_POOL_INVALID_CONFIG`. `startup` distinguishes a worker that failed before importing its entry from a runtime crash; handler failures copy the original `code` and `message` into `handlerCode` and `handlerMessage`.

Streams deliver batches of at most `batchSize` items. The worker holds two credits and waits for the consumer to consume a batch before producing the next, bounding memory in flight; cancelling or timing out a stream terminates its worker and later calls run on a fresh worker.

## Loop health

`ctx.loopHealth.snapshot()` returns the open window and retained closed windows of event-loop delay, heap used, RSS, and major-GC time. Each window reports `count`, `minMs`, `meanMs`, `p50Ms`, `p90Ms`, `p99Ms`, `maxMs`, `heapUsedBytes`, `rssBytes`, and `majorGcMs`. Closing a window whose p99 exceeds `warnP99Ms` writes one warning to the local log; disposal stops sampling and makes `snapshot()` return `undefined`.

## Package map

- [`worker-pool`](../../packages/compute/worker-pool/README.md) — `ctx.workerPool` service and `WorkerPoolError`.
- [`loop-health`](../../packages/compute/loop-health/README.md) — `ctx.loopHealth` monitor and window types.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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
