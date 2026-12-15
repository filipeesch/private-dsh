# Proposal

## Why

With six or more active agents the Host's main thread is shared by every conversation, so any synchronous CPU burst delays all of them. Profiling the real Host (2026-12-15, the master checkout at the Explore handoff) showed the DSH-owned burst is the cold read of a persisted Session log: one synchronous run of 324 ms in `decodeStoredLog`/`readZstdPrefix` in a 120 s window, because the decoder yields only every 500 ms. Offline, a 35 MB log (13,813 events) costs 585 ms of decode and scan, 46 ms of validate and freeze, and 378 ms more when `session-query` clones every event. Plugins that need CPU-bound work off the main thread, such as the Kanban plugin, have no supported primitive, and a freeze is only visible through a manual profile. Baseline evidence is in the Explore handoff and the ignored `.verification/perf-investigation/dsh-explore-2026-12-15/` directory of the Kanban checkout.

## What Changes

- Slice the Zstandard log decode into a configurable time budget (default about 8 ms) so no synchronous run caused by a cold read exceeds 16 ms.
- Decode and parse logs above a configurable compressed size in a worker thread and return events to the main thread in batches, which is measured at 0.8 to 1.5 ms of main-thread gap against about 137 ms for one large `postMessage`. A visible fallback keeps small logs and unavailable workers on the sliced main-thread path.
- Bound the cold prepared-Session cache by retained bytes as well as by count, and deliver frozen persisted events from `session-query` reads instead of cloning each event.
- Add a generic worker-pool service for plugin CPU-bound work: small bounded pool, `AbortSignal` cancellation, memory limits, FIFO order with per-key serialization, typed errors, result and batched-stream calls. The Kanban plugin is the first consumer, not the design target.
- Add an event-loop delay monitor service that exposes percentiles, heap and GC figures to code and to the local log, with no network egress.
- Memoize the PTC tool-SDK render and reuse the assembled system-prompt text between agent steps when inputs are unchanged, with byte-identical model-visible output.
- Add a deterministic cold-read benchmark (24,000+ events) and unit tests for the pool and the monitor.
- Record an outcome for every other finding: `checkpoint`, `enqueueLive` clone and the SQLite index need no change (measured or not mounted); memory origin is partly explained and the remainder is documented.

## Capabilities

### New Capabilities
- `session-cold-read`: bounds main-thread occupation and retained memory when a persisted Session log is read cold.
- `worker-pool`: a plugin-usable pool of worker threads for CPU-bound work with cancellation, limits, ordering, and typed failures.
- `loop-health`: continuous event-loop delay and memory measurement exposed for diagnosis without egress.
- `prompt-step-reuse`: reuses unchanged tool-SDK and system-prompt text across agent steps without changing what the model receives.

### Modified Capabilities
<!-- None. Existing specs do not cover these behaviors. -->

## Impact

- Code: `packages/session/session-persistence-jsonl` (decode slicing, worker read, config), `packages/session-query/session-query` and `session-query-sqlite` config (byte-bounded cache, frozen delivery), `packages/core/tool-executor-ptc` and `packages/core/system-prompt` (reuse), a new package group for `worker-pool` and `loop-health`, `benchmarks/`, bundle `cordis.patch.yml` rows.
- APIs: new pre-stable service surfaces; new optional `Config` fields; `session-query` read results for persisted logs become frozen shared objects (consumers that mutated them must copy).
- Docs: package READMEs (bilingual per `docs/AGENTS.md`), architecture package table, benchmark Agent Note.
- Constraints: no new network egress; `pnpm run verify-private-distribution` and `verify-application-entrypoints` keep passing; the inspector stays on 127.0.0.1.
- Out of scope: Kanban plugin costs (sibling card), other processes' load, the unexplained off-heap share of RSS.
