# Proposal

## Why

A live profile of the running Host (PID 63229, code at the base revision recorded in the review handoff, 2026-12-15 23:41Z, 120 s, load average 156 to 280) shows the main thread idle only 26.8% of the time, with 128 synchronous runs of 100 ms or more and an event-loop delay p99 above 50 ms in 12 of 12 ten-second buckets. The DSH-owned causes are the managed-process exit poll (`_kill`, 12.9% of the thread), the unsliced relationship validation at the end of every cold log read, per-call directory scans in `findLog`, process spawn under CPU contention, and large synchronous serialization in the gateway. Memory is 2.52 GB of heap, of which 404 MB are live tool results with no byte bound and at least one 154 MB agent pinned by a file watcher.

Evidence, scripts, raw profile, and the full diagnosis: `/Users/filipe.esch/projects/pessoal/deepseek-harness-kanban/.verification/perf-investigation/dsh-after-2026-12-15/explore-2-live/` (`PLAN.md`, `live-profile-23-41/`, `scripts/`, `results/`).

## What Changes

- Managed-process exit observation stops probing a process group while its leader is alive and shares one sweep across all pending groups, with a cadence proportional to the measured probe cost.
- `skill-filesystem` creates its file watchers outside the initiating Agent's async context so a watcher no longer pins an Agent and its Session log.
- `SessionToolResults` gains per-Session and global byte bounds and evicts the oldest results when either is exceeded.
- `findLog` stops re-scanning every project directory and re-probing the legacy flat layout on each call; it resolves from a bounded id-to-directory cache and falls back to the full scan.
- Cold log reading validates stored relationships in time-budgeted slices on both the main-thread and worker paths, replaces a deep-equality call on the hot path with an indexed comparison, and lowers the default worker threshold from 4 MiB to 1 MiB.
- The cold prepared-Session cache default byte bound falls from 256 MiB to 64 MiB.
- Ordinary POSIX process spawns that use collected output run in a worker thread so a stalled `posix_spawn` no longer blocks the Host event loop.
- The gateway reports slow stream-frame serialization per endpoint so the offending endpoint can be identified from a later profile.
- Benchmarks and documentation: extend `benchmarks/session-cold-read` with the 0.5 to 4 MiB range and a many-compactions log; add `benchmarks/subprocess-lifecycle`; add an Agent Note.

Corrections to the originating brief that this change preserves: the full `before`/`after` tool result value is not in the Session log (only `content` and `meta`), so the live copy cannot be re-read from disk; the per-spawn cost is about 3 ms and the stall is CPU contention, so only moving the spawn off the main thread helps; the long cold-read run is the unsliced relationship validation on both paths, not the worker threshold; the p99 acceptance criterion cannot be met by DSH alone while the Kanban plugin in the same process spends about 30 s in 28 long runs, so it is informative here.

Out of scope: the Kanban plugin (`structuredClone` in `runCoordinationPlan`, own card), `dsh-subscriptions`, load from other machine processes, Windows and Linux contained-spawn paths, and a complete heap snapshot (blocked by machine swap; the owner repeats it later).

## Capabilities

### New Capabilities
- `subprocess-host-responsiveness`: managed-process exit observation and ordinary spawn must not occupy the Host main thread beyond a bounded share.
- `live-tool-result-retention`: live tool results kept for trajectory inspection are bounded by bytes per Session and globally.
- `skill-watcher-lifetime`: skill-directory watchers do not retain the Agent that triggered them.
- `session-log-lookup`: locating a Session log costs a bounded number of filesystem operations independent of the project count.
- `gateway-stream-diagnostics`: slow stream-frame serialization is reported with the endpoint that produced it.

### Modified Capabilities
- `session-cold-read`: relationship validation runs in budgeted slices on both read paths; the worker threshold default and cache byte default change; the benchmark covers the 0.5 to 4 MiB range.

## Impact

- Code: `packages/subprocess/subprocess-local`, `packages/skill/skill-filesystem`, `packages/client/ui-trajectory`, `packages/session/session-persistence-jsonl`, `packages/session/session-format-v3-to-v4`, `packages/session/session-format`, `packages/session-query/session-query` and `session-query-sqlite`, `packages/api/gateway`, `benchmarks/`.
- Config keys: new `maxBytesPerSession` and `maxBytesTotal` on `SessionToolResults`; changed defaults of `workerReadThresholdBytes` and `preparedSessionCacheBytes`. No persisted format, wire, or session event changes; no new network egress.
- Acceptance is measured against the live baseline in design.md, with the live profile repeated by the same method before the change is archived.
