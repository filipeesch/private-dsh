---
description: "Plugin-usable worker-thread pools over a plugin's own ESM worker module: bounded workers, queue limits, AbortSignal cancellation, timeouts, memory limits, ordering, streaming, and typed errors."
kind: "package-reference"
---

# @deepseek-ai/dsh-worker-pool

English | [中文](README.zh.md)

## Summary

`dsh-worker-pool` provides `ctx.workerPool`, a service that lets a plugin move CPU-bound work onto a small bounded pool of Node worker threads. The plugin passes a file URL to its own ESM worker module whose named exports are the handlers; it needs no Host code and registers no global callback. Calls support `AbortSignal` cancellation, per-call and idle timeouts, a bounded queue, memory limits, per-key ordering, batched streaming with backpressure, and a closed error taxonomy. Workers live only inside the Host process and open no network listener.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Inject `workerPool` (or read it with `ctx.get('workerPool')` when optional), then create a named pool over the plugin's worker module:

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

The worker module exports plain functions (or async iterables for streams) under the handler names passed to `run` and `stream`. A pool belongs to the calling context: disposing that context terminates its workers and rejects pending calls with `WORKER_POOL_DISPOSED`.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `maxWorkers` | `8` | Maximum total workers reserved by every live pool |
| `defaultPoolSize` | `1` | Default worker count for a pool that omits `size` |
| `defaultMaxQueue` | `32` | Default pending-call limit for a pool that omits `maxQueue` |
| `defaultIdleTimeoutMs` | `30000` | Default idle time before an unused worker exits |
| `defaultTaskTimeoutMs` | `60000` | Default per-call timeout |
| `maxOldGenerationSizeMb` | `256` | Default old-generation heap limit per worker |

Pool options may lower `size`, queue, timeouts, and `resourceLimits`; the sum of all pool sizes must stay within `maxWorkers`. Invalid values throw `WorkerPoolError` with code `WORKER_POOL_INVALID_CONFIG` and name the field. Every call failure carries a stable code: `WORKER_POOL_ABORTED`, `WORKER_POOL_TIMEOUT`, `WORKER_POOL_QUEUE_FULL`, `WORKER_POOL_WORKER_CRASHED`, `WORKER_POOL_OUT_OF_MEMORY`, `WORKER_POOL_HANDLER_FAILED`, or `WORKER_POOL_DISPOSED`. A startup failure has `startup: true`; a handler failure keeps the original code and message in `handlerCode`, `handlerMessage`, and `cause`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Dispatch and backpressure

Each worker is wrapped by a generated data-URL shim that imports the plugin's worker entry, announces readiness, and dispatches named handlers. Source `.ts` entries register the repository's tsx loader inside the worker; built `.js` and `.cjs` entries run under plain Node. The pool starts at most `size` workers per pool and lazily replaces a terminated or crashed worker. Streams use a credit window of two batches: the worker waits for a consumer acknowledgment before producing the next batch, so a slow consumer bounds memory in flight.

### Ownership and ordering

Calls enter one FIFO queue per pool; a call starts only when the queue head is not blocked by a running call with the same `key`, preserving submission order. Cancellation, timeout, and disposal terminate a running worker and reject its call, then the next queued call proceeds on a fresh worker. An idle worker exits after `idleTimeoutMs`.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Compute subsystem](../../../docs/subsystems/compute.md) — `WorkerPoolError`, `Config`, and the `ctx.workerPool` API.
- [Loop health monitor](../loop-health/README.md) — local event-loop delay and memory diagnostics.

-----

<a id="model-experience"></a>
## Model Experience

None, as the pool runs plugin-owned handlers on worker threads and exposes no tool, prompt section, or model-visible text.

#### KV Cache effect

None; worker calls never alter provider requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- A cancelled or timed-out stream terminates its worker rather than cancelling cooperatively; in-flight work already executed on the thread is discarded.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
