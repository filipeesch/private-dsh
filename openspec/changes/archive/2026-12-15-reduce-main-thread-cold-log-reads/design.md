# Design

## Context

See proposal.md for motivation. Observed facts that shape the approach (Host PID 39671, Node 24.21, six agents, the master checkout at the Explore handoff):

- Cold reads are triggered by `SubagentManager.observeContinuation` → `SessionQuery.observeSession` → `readColdSessionLog` → `persistence.open('read')`, and by agent-loop resume → `persistence.open('write')`. Both end in `requireStoredLog` → `decodeStoredLog` → `readZstdPrefix`.
- `readZstdPrefix` decodes frame by frame but yields only when 500 ms have passed (`ZSTD_DECODE_YIELD_INTERVAL_MS`). The longest observed run was 324 ms.
- Offline, 35 MB compressed, 13,813 events: decode and scan 297 to 585 ms, validate 15 ms, freeze 31 ms, per-event clone in `session-query` 378 ms.
- Worker measurements: decode and parse take about 525 ms in the worker with 1 to 6 ms of main-thread gap; one `postMessage` of all events costs about 137 ms of blocking deserialization on the main thread; batches of 250, 500, and 1000 events leave a 0.8 to 1.5 ms gap; worker start takes 12 ms.
- `packages/session/session-persistence-jsonl/src/migration-verifier.ts` already spawns a worker thread (data: URL with tsx registration from source, `lib/worker.cjs` when built).
- The snapshot of the live Host shows the cold cache is not a large retainer (no cold-cache chain at or above 30 MB), so the byte bound is a safeguard, not the memory fix. Memory retained by live agents, Kanban watchers, and duplicated prompt strings is partly explained; about 1.8 GB of RSS outside the JS heap is unexplained.
- SQLite search mounts with `openAt: never` in the base and web bundles and in the owner's profile; `observeLive` runs only inside a search reconcile, so it is out of scope.
- The Kanban plugin is an esbuild bundle that keeps `@deepseek-ai/*` external and has no worker entry. Its CPU-bound pure function is `projectTranscript`; `QuestionIndex.apply` is stateful and stays on the main thread; `sharingSignature` is small and needs memoization only.

## Goals / Non-Goals

**Goals:**
- No synchronous run above 16 ms attributable to a cold read, and at most 200 ms of main-thread CPU for the 35 MB reference log with the worker path.
- A public, generic worker-pool service and an event-loop delay monitor that any plugin can consume.
- Byte-identical model-visible prompt text with less per-step work and one retained copy of unchanged text.
- A deterministic regression gate and unit coverage for the new services.

**Non-Goals:**
- Kanban plugin costs, including the `QuestionIndex` algorithm and watcher retention.
- Making the pool run the Host's own agent loop or tools.
- Explaining the off-heap RSS share or changing GC settings.
- Remote or network-exposed diagnostics.

## Decisions

### D1. Time-budget slicing replaces the 500 ms yield
`readZstdPrefix` measures the time spent since its last yield and yields through `scheduler.yield()` once the budget is reached, checking after every frame and inside the scan loop. The budget is a validated `Config` field of the persistence plugin (default 8 ms). Frame size bounds the worst slice: with 7,044 frames in the largest log the mean frame is about 5 KB, so a frame rarely dominates. If a single frame still exceeds the budget it is accepted and recorded in the benchmark.
Alternative: keep the constant and lower it. Rejected because the repository requires deployment-varying choices to be `Config`, and a constant gives no way to tune per machine.

### D2. Worker read with batched transfer, same validation on the main thread
Above a configured compressed size (default 4 MB) the plugin hands the file bytes to a pool worker that decompresses frames and parses JSONL lines, then posts events in batches of a configured size (default 500) with a credit window of at most two outstanding batches. The main thread feeds each batch to the existing `SessionLogScanner` restore path in place of the buffer feed, so header, relationship, and torn-tail checks stay in one implementation; `validateStoredEvents` and `freezeStoredEvents` run per batch within the slice budget. Torn-frame recovery stays on the main thread because it handles at most one frame. Only current-generation zstd logs use the worker; migration of earlier generations keeps its existing path.
The scanner today consumes raw plaintext chunks. The implementation adds a second entry that accepts already parsed rows, sharing `consumeEventLine` logic after JSON.parse, so parsing in the worker does not fork validation. If that extraction cannot keep behavior identical, the worker returns plaintext bytes in transferable batches instead (decode in the worker, parse on the main thread in slices); the spec requirements hold for either.
Alternative: one `postMessage` of all events. Rejected by measurement (about 137 ms blocking). Alternative: parse on the main thread after a transferred plaintext buffer. Kept as the stated fallback because transferable buffers avoid structured clone, at the cost of about 250 ms of sliced parse on the main thread for the reference log.
A failure of the worker path is reported as a typed error and the read falls back to the sliced main-thread path only for start failures, with a warning in the local log; a crash after batches began fails the read, because partial events never count as a complete log.

### D3. Generic worker-pool service
A new service `ctx.workerPool` (Service Definition plus a Node `worker_threads` provider) in a new package group `packages/compute/`. Placement follows the rule that a package group README and `packages/README.md` list every group; `util/` is rejected because its packages register no service.
Surface: `pool(options)` returns a handle with `run(handler, input, { signal, transfer, timeoutMs, key })` and `stream(handler, input, { signal, batchSize })`. `options` hold `name`, `entry` (a file URL of the plugin's own ESM worker module that exports named handler functions), `size`, `maxQueue`, `resourceLimits`, `idleTimeoutMs`, and `taskTimeoutMs`. The global ceiling on total workers and the default limits come from the service's `Config`; per-pool values are validated against them.
Scheduling: one FIFO queue per pool; a call with a `key` waits until no running call has that key. Abort of a queued call removes it; abort of a running call terminates the worker and starts a replacement lazily. Idle workers exit after `idleTimeoutMs`. `Worker` `resourceLimits` implement the memory bound; `ERR_WORKER_OUT_OF_MEMORY` maps to the out-of-memory error. Errors extend `HarnessError` with codes `WORKER_POOL_ABORTED`, `_TIMEOUT`, `_QUEUE_FULL`, `_WORKER_CRASHED`, `_OUT_OF_MEMORY`, `_HANDLER_FAILED`, `_DISPOSED`; a handler error keeps its original code and message in `cause` and a copy in the failure fields.
Worker entry resolution reuses the `migration-verifier.ts` pattern: under TypeScript source a `data:` bootstrap registers tsx before importing the entry; built plugins pass a plain `.js` or `.cjs` URL. The pool wraps the plugin's entry in a small host-side shim module that imports it and dispatches by handler name, so plugins need no host code. Plugins never launch a new Node app: workers live inside the profile process, so the application-launch rule is unaffected.
Kanban fit: the plugin adds a second esbuild entry (for example `lib/worker-transcript.js`) exporting `projectTranscript`, resolves it from its own `import.meta.url`, and passes events as batches or transferable bytes. The pool does not host stateful per-event work.
Alternative: adopt a third-party pool library. Rejected because the repository policy prefers a dependency only when it removes owned code and tests, and none of the candidates gives key serialization, abort-to-recycle, typed errors, and the application-launch constraints together; the owned core is small.

### D4. Event-loop delay monitor
`ctx.loopHealth` wraps `perf_hooks.monitorEventLoopDelay`. A ring of per-window snapshots (default ten-second windows, six kept) is rotated on a timer that is `unref`'d. Each snapshot also records `process.memoryUsage()` figures and the summed duration of major GC entries from a `PerformanceObserver`. When the p99 of a closed window exceeds `warnP99Ms` (default 100) the monitor logs one warning through the existing logger. Reads are synchronous and cheap. No endpoint is added; consumers read through the service and an event.
Alternative: expose an HTTP endpoint. Rejected: it widens the network surface that `PRIVATE.md` forbids growing.

### D5. Frozen delivery and a byte-bounded cache in `session-query`
`SessionCorpus.load` returns the observation's frozen events for persisted sources, and `readSession` returns them as readonly. Headers stay structured clones. Live snapshots stay detached clones because the live log keeps appending. `SessionObservationReader` gains an optional `preparedSessionCacheBytes` bound, estimated from the compressed size of the stored revision multiplied by a measured expansion factor recorded with the benchmark (35 MB compressed retained about 142 MB of heap, a factor near 4), and evicts in least-recently-used order while holding pins. Consumers that mutated returned events (`session-log-export`, `tool-session-query`) are updated in the same change.

### D6. Prompt reuse by input identity, not by time
`renderToolsSdk` results are cached per tool-registry version and program format, where the registry version increments on any registration or schema change. The cache holds one rendered string per key and the same reference is returned to every agent. `assemble` reuses the previous section text only when the provider outputs it reads are equal by identity or value; any variable or section change recomputes. Output is compared against a full recomputation in a test. No change to what is logged or sent to the model.
Alternative: time-based TTL. Rejected: it can send stale tool declarations.

### D7. Outcomes without implementation work
`checkpoint` (91 ms in 120 s), the `enqueueLive` clone (30 ms in 120 s), `findLog`, and `rejectLegacyFlatArtifact` (filesystem stat cost) are recorded as measured without action unless the after-profile shows them above 0.5%. The SQLite index is recorded as not mounted. The memory finding is recorded as partly explained.

## Risks / Trade-offs

- [Worker parse diverges from the main-thread decoder] → one shared row-validation path, equality tests on every fixture, including torn tail and unknown event type.
- [Worker unavailable in the single-file runtime] → built `.cjs` entry, a start-failure fallback to the sliced path, and a built-worker test.
- [Frozen events break a mutating consumer] → audit all `readSession` and `load` callers in this change; freezing makes a mutation throw in strict modules, so tests catch it.
- [Batch credits stall on a stuck consumer] → bounded credit window and cancellation by signal.
- [Pool memory limit hides a leak in a plugin handler] → typed out-of-memory error, worker replacement, and counters on the pool handle.
- [Time-based slicing adds yields and slightly lengthens total read time] → measure total wall time in the benchmark; the budget accepts up to 20% longer wall time for the reference log.
- [The after-measurement needs a Host restart] → request the owner's authorization at that moment; the benchmark stays as the complementary gate.

## Migration Plan

Additive configuration with defaults; no session format change and no stored data rewrite. Rollback is reverting the commits; setting the worker threshold to a very large value disables the worker path and the slice budget can be raised without code changes. Pre-stable service APIs: update every consumer in this change.

## Open Questions

- Exact package group name and directory for the two new packages (`packages/compute/` is proposed); apply may choose a different existing group if `docs/architecture.md` requires it, without changing the specs.
