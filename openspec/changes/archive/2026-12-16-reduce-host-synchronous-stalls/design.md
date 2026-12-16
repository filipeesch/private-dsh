# Design

## Context

See proposal.md for motivation. Base revision is origin/master at proposal time (the merge base recorded in the review handoff; merge of PR #12). All measurements come from the Host at that revision; raw data and scripts are under `/Users/filipe.esch/projects/pessoal/deepseek-harness-kanban/.verification/perf-investigation/dsh-after-2026-12-15/explore-2-live/`.

Current behavior that shapes the approach:

- `packages/subprocess/subprocess-local/src/spawn.ts`: `fallbackOwner.waitForExit` loops `while (alive()) await sleepTick()` (15 ms) per handle, where `alive()` is `process.kill(-pid, 0)`. It runs from the moment termination starts or the direct child settles, and for the lifetime of every handle that is awaited. The same handle's `waitForExit` is also called by the provider at disposal. `linux-scope.ts` and `windows-job.ts` have their own owners.
- `spawnSubprocess` calls `child_process.spawn` synchronously on the main thread with `detached: true`, stdio `[pipe|ignore, pipe|inherit, pipe|inherit]` plus an optional control pipe at fd 9. `bash-local` requests stdin `ignore` or `{ data }` and stdout/stderr `collect`.
- `session-persistence-jsonl`: `finishZstdPrefix` ends both read paths with `scanner.finish()`, which runs `assertReleasedV4Relationships` and `assertV4LifecycleRelationships` over every event in one synchronous call; `Relationships.span` compares surface slices with `isDeepStrictEqual`. `findLog` iterates every project directory and calls `rejectLegacyFlatArtifact` (two `open`s) plus `resolveGenerationInDirectory` (`readdir`) in each.
- `skill-filesystem` creates `watchFile` (ancestor mode) and chokidar watchers inside whichever Agent's turn first retained a root, so Node's `AsyncContextFrame` for the watcher holds that Agent. In a heap snapshot the largest `ReactLoopAgent` (154.5 MB) is retained by `(Global handles) > StatWatcher > AsyncContextFrame`; in an isolated reproduction (`scripts/als-leak.mjs`) a `watchFile` created inside `AsyncLocalStorage.run` keeps the object alive (148 MB after GC) and one created outside, or inside `als.exit`, does not (4 MB).
- `SessionToolResults` keeps `before`/`after` full-file strings per `callId` bounded only by count (1000 per Session). The Session log stores only `content` and `meta` for these results, so the live value is the only source for trajectory inspection.

## Goals / Non-Goals

**Goals:**
- Remove each DSH-owned stall and retention source diagnosed, with the targets in the baseline table below.
- Keep behavior that callers rely on: exit/termination semantics, legacy-layout and duplicate-id errors, frozen shared event state, trajectory inspection for recent results.
- Make the one unisolated cause (gateway frame size) attributable instead of guessing.

**Non-Goals:**
- Kanban plugin costs (28 long runs, `structuredClone`), `dsh-subscriptions`, other machine processes.
- Linux scope and Windows Job spawn paths (they keep their own owners); terminals (PTY).
- Changing any persisted format, wire protocol, or session event.
- A full heap snapshot, and changes to Agent or Session lifecycle other than the watcher fix.

## Baseline and acceptance contract

Method (same as the originating card): `kill -USR1 <host pid>`, `Profiler.setSamplingInterval(1000)`, 120 s, bucketed `monitorEventLoopDelay` every 10 s, `process._debugEnd()` at the end (port 9229 must show 0 listeners), recording load average, swap, and active agents. Scripts: `watch3.mjs`, `incl.mjs`, `runs2.mjs`, `killdist.mjs`, `spawnprof.mjs`.

Baseline (2026-12-15 23:41:13Z, Host PID 63229, load average 156 to 280, swap 44 of 45 GB):

| Metric | Baseline | Target after |
|---|---|---|
| Idle | 26.8% | informative |
| `_kill` self time | 12.9% (16.8 s; 1,438 stretches, 16 of them >= 100 ms, max 238 ms) | <= 0.5% |
| findLog + rejectLegacyFlatArtifact inclusive | 0.39% + 0.35% (3.0% + 2.2% in the 22:19Z window) | <= 0.1% |
| Runs >= 100 ms dominated by cold read, findLog, or spawn | 1 cold read (264 ms), 8 spawn (max 1.31 s) | 0 cold read or findLog; spawn runs become worker-side |
| Unsliced `finish()` run | 195 ms (23:41Z), 134 ms (22:19Z) | <= 16 ms per slice |
| Gateway runs >= 100 ms | 5 (max 428 ms) | each with a matching warning, or fixed |
| `_SessionToolResults` retained | 404 MB (22:19Z snapshot, 9 agents) | < 50 MB, same load |
| heapUsed | 2.52 GB | < 2.0 GB (projection 1.9 to 2.0 GB, overlap possible) |
| Cold prepared-Session cache | 112.5 MB retained | <= 64 MiB estimated |
| p99 event-loop delay buckets <= 50 ms | 0 of 12 (best 52 ms) | informative until the Kanban card lands |

Isolated measurements that fix the numeric contracts:
- Probe cost: `kill(-pgid, 0)` is 0.15 ms for one idle process and 2.1 to 2.3 ms under load for a 4-member group, 13 ms for 300 members. Modeled 9 groups of 4 members at 15 ms cadence spend 74% of wall time in `kill()`; the proposed shared sweep spends 5.0% (and 0.26% thread CPU).
- Spawn: 2.8 to 3.8 ms inside the live Host with production options and a profiler on; under 150 CPU-bound processes, main-thread spawn gives timer-gap p99 39 to 133 ms and the worker variant gives 7 to 13 ms (max 18 to 41 ms). Without contention both are 3 ms.
- Cold read with warm pool, real logs under load 80 to 100: main-thread CPU median 19.6 ms (0.5 to 1 MiB) and 48.9 ms (2 to 4 MiB) vs worker 13.0 and 36.7; worst slice 17.6 ms on the main path; the relationship validation alone is 10.2 ms with `isDeepStrictEqual` vs 2.2 ms indexed for 131 compactions over 20,000 surface entries.
- Cache factor: retained heap per compressed byte, median 2.8x (range 1.7x to 9.2x, 16 logs).

**Deferral (owner decision, 2026-12-16):** the live-profile and inspector-memory comparison (tasks 10.3 and 10.4) is measured after merge and deployment, not before; the targets above are unchanged. Isolated mechanism evidence recorded before merge: shared sweeper vs per-group polling (timer-gap p99 13 ms vs 128 ms, probe share 0.049 vs 0.68), worker vs main-thread spawn under CPU contention (timer-gap p99 4.75 ms vs 77.7 ms in the prototype gate, 39 to 53 ms vs 79 to 96 ms in review reruns), locator one-`readdir`, byte-bound and watcher-retention tests. The sliced relationship validation (D5) showed no change in main-thread occupation on two real compaction-heavy logs (within noise), so its benefit is confirmed or refuted only by the post-merge profile.

Targets are goals, not measured results. The repeated live profile and the isolated benchmarks are the deciding checks; the machine's load makes absolute wall times unstable, so comparisons use CPU time, run counts, and ratios.

## Decisions

**D1. One shared exit sweeper per subprocess provider.** Replace the per-handle loop by a provider-owned sweeper. `alive()` returns true without probing while the direct child has not settled. After the leader settles, the handle registers with the sweeper; a sweep probes each pending group once and schedules the next at `max(15 ms, 19 x sweepDuration)`. Termination (`terminate`, provider disposal, Host exit) triggers an immediate sweep so escalation timing is unchanged. The timer stays ref'd, as now, so an awaited teardown keeps the loop alive. Alternatives: raising the fixed interval (still scales with handle count and probe cost), `pidfd`/`kqueue` EVFILT_PROC (not available through Node), polling `ps` (more expensive). The sweeper lives in `subprocess-local` and serves the macOS/POSIX fallback owner; `linux-scope.ts` and `windows-job.ts` are read and changed only if they contain the same polling loop.

**D2. Create watchers outside the Agent's async context.** `skill-filesystem` wraps watcher creation (`watchFile`, chokidar) in `ctx.agents.withoutInitiator(...)` when `agents` is available (optional service via `ctx.get`), per the initiator-scope note: unrelated timers, queues, and deployment infrastructure start under `withoutInitiator`. Alternative: create watchers at plugin activation; rejected because roots are discovered per cwd on demand. Whether `fs.watch`/chokidar also holds the frame is verified by the retention test and fixed with the same wrapper if so.

**D3. Byte-bounded live results with eviction, not re-read.** Track the UTF-8 JSON size of each stored value at insertion (one serialization, only when the value can contain strings of size; a cheap structural estimate for scalars), keep per-Session and global insertion order, evict oldest-first when either bound is exceeded, and never retain a value larger than the per-Session bound. Defaults 8 MiB per Session and 48 MiB global, sized so a typical 9-Session load holds well under 50 MB while a single large `apply_patch` result stays inspectable. Re-reading from the log is not possible (the log has no `before`/`after`), and persisting the full contents would change the log format and violate the existing durability rule that model-visible state is reconstructable from the log (these values are not model-visible, but adding them is outside this change).

**D4. Memoized Session locator with full-scan fallback.** Keep a bounded map `SessionId -> project directory` filled by `list()` and by every full scan. A hit performs one `readdir` of the Session directory; any miss or ENOENT falls back to the full scan, which refreshes the cache and keeps duplicate-id detection. `rejectLegacyFlatArtifact` leaves `findLog` because `ensureRootEncoding` already rejects the legacy layout once per process through `listSessionDirs`; the legacy check is therefore unchanged in effect. Duplicate-id detection becomes a property of full scans (documented). Alternative: inotify/FSEvents invalidation (new watcher cost and a new failure mode).

**D5. Incremental relationship validation on both paths.** Expose the existing validators as an accept-per-event object with `finish()`, and drive it from `finishZstdPrefix` in slices bounded by `readSliceBudgetMs` with `scheduler.yield()` and the abort signal, so main and worker paths share one implementation (the worker still parses; validation stays on the main thread, as today). The hot-path `isDeepStrictEqual` in `Relationships.span` becomes an indexed integer comparison. The session-format `decoder.finish` is read first; if it is linear in event count it is sliced the same way, otherwise the finding is recorded and the task notes why. Alternative: validate in the worker (rejected: the validators need the whole artifact and the shared `knownEventTypes` set from the main thread, and the same-implementation property would be lost).

**D6. Worker threshold 4 MiB to 1 MiB.** Measured CPU relief 25 to 38% on the main thread for 0.5 to 12 MiB logs at equal slice behavior, with wall-clock latency equal or worse for 2 to 4 MiB; 38% of local logs are >= 0.5 MiB and 17% >= 1 MiB. 1 MiB keeps the common small log on the lowest-latency path and moves the heavier ones off-thread. The key remains configurable.

**D7. Cache default 64 MiB.** The measured factor (median 2.8x) means 64 MiB estimated holds roughly 16 MiB of compressed logs, which is more than the five-entry count bound usually allows, so the byte bound now binds and limits the 112 MB observed. The factor 4 and the config key stay.

**D8. Spawn in a worker thread, only for the fallback owner with collected stdio.** A `spawn-worker` in the existing `dsh-worker-pool` starts the child and reports `started{pid}`, output chunks, and `exit`; the provider keeps `OutputCollector`, spill, `terminate` (`process.kill(-pid)` from the main thread), grace timers, abort handling, and the `ChildProcess`-compatible surface the rest of `subprocess-local` expects. Only specs whose stdio is `ignore`, `{ data }`, or collect, and no control pipe, take the worker; other specs and non-fallback containment use the current path. A worker that cannot start falls back to a main-thread spawn with one warning. The worker pool size is 1 (spawn is fast when not contended; ordering is kept). Alternatives: `detached` with simplified stdio (does not remove `posix_spawn` from the main thread), a persistent spawner process (extra process and IPC; larger change). The benchmark in D10 is the decisive check, and this item is dropped from the change if the prototype in the worker cannot meet the timer-gap target.

**D9. Gateway diagnostic only.** Time `JSON.stringify` in `send()` and log one warning per endpoint per minute above 50 ms with the frame bytes. A fix (pagination, delta frames) requires knowing the endpoint and is not in this change unless the warning or a size test identifies a regular frame over 1 MiB from a DSH endpoint during Apply measurement; then it is recorded as a follow-up item for review, not silently added.

**D10. Guards.** Extend `benchmarks/session-cold-read` with deterministic synthetic logs at 0.5, 1, 2, and 4 MiB and a log with at least 100 compactions, on both paths, asserting the longest synchronous run and main-thread CPU. Add `benchmarks/subprocess-lifecycle`: background CPU load scaled to the core count, nine surviving four-member groups, 40 spawns, asserting the timer-gap p99 on the main thread. Budgets are source constants with reference-machine expectations separate from CI scaling (benchmarks/AGENTS.md). An Agent Note records the watcher-lifetime rule and the byte-bound decision.

## Risks / Trade-offs

- [Spawn in a worker changes who owns the `ChildProcess`] → the main thread signals the process group by pid (already how termination works) and never needs the worker's handle; the full lifecycle suite runs against both spawn paths, and the fallback to main-thread spawn is covered.
- [A larger exit-poll interval delays `waitForExit` resolution] → at most about 19x the sweep cost (about 40 ms for typical groups, 250 ms cap by age), while termination triggers an immediate sweep; teardown deadlines (10 s) are unaffected.
- [Duplicate session ids are detected only on full scans] → the cache fills from `list()` and full scans; an uncached id always takes a full scan; a spec scenario and test pin this.
- [Evicting live results removes content a user is inspecting] → the per-Session bound (8 MiB) is far above typical results; eviction is the existing documented behavior (`available: false`); an oversized single result is reported unavailable.
- [Slicing validators could change error ordering] → equivalence tests compare outcome and error text against the unsliced result for valid, torn-tail, corrupt, and invalid-relationship logs.
- [Threshold 1 MiB adds worker latency for 1 to 2 MiB logs] → measured wall-clock penalty is below 70 ms; configurable.
- [Gateway cause stays unisolated] → the diagnostic makes it visible; acceptance requires each long gateway run to carry a matching warning.
- [Machine load] → numeric acceptance on shared-load hosts uses ratios, counts, and CPU time; the p99-bucket criterion from the originating brief is informative here and becomes a gate after the Kanban card.

## Migration Plan

No persisted data, wire, or event changes. Two new `SessionToolResults` config keys have defaults; two defaults change (`workerReadThresholdBytes`, `preparedSessionCacheBytes`) and are documented in package READMEs. The behavior change for a Host operator is memory and responsiveness only. Rollback: revert the commit; no data migration. The spawn worker is gated by a config switch in the worker's absence (fallback path), so a field problem can be bypassed by disabling worker threads without code changes.

## Open Questions

- Which gateway endpoint produces the 428 ms frame: answered by the warning during the final live profile; it only changes a follow-up, not this change's tasks.
- Whether `fs.watch`/chokidar also pin the Agent: answered by the retention test in task 2.
