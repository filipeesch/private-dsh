# Proposal

## Why

Since PR #14, collected-output POSIX spawns start from a worker-thread pool. `runWorkerSpawn` streams the child through `pool.stream('spawnProcess', …)` without a `timeoutMs`, so the pool's 60 s default call timeout (`DEFAULT_TASK_TIMEOUT_MS`) applies to the command lifetime. Any command that runs 60 s or longer is aborted with `WORKER_POOL_TIMEOUT` while still healthy, its output is cut, and the child (created by the terminated worker thread) is never reaped and stays `<defunct>`. The `bash` tool allows 120 s by default and 600 s at most, so every command between 60 s and the tool timeout is affected whenever the spawn lands on the worker. No test ran a command above the pool timeout (the longest was 25 s).

The post-merge production profile (Host PID 4042, 2026-12-16 09:34Z, 120 s, load average 21, swap 2.3 of 3 GB) also left four small costs: spawn still on the main thread (1.2% of the thread), exit-sweeper probe exceptions (1.15%), zstd append plumbing (0.39%), and cold-read adoption and freezing (0.36%). Two more (request body encoding 0.16%, GC 1.3%) need no action.

Evidence, already measured and NOT repeated by this change: `/Users/filipe.esch/projects/pessoal/deepseek-harness-kanban/.verification/perf-investigation/dsh-after-2026-12-15/explore-3-prod/` (`EVIDENCE.md`, `watch.cpuprofile`, `long2.mjs`, `orphan.mjs`). Base revision: the merge of PR #14 on master.

## What Changes

- **Bug fix (mandatory).** The spawn worker stream is given an explicit `timeoutMs` equal to the largest timer delay, so the command lifetime belongs to the spec's `signal`/`graceMs` and the tool timeout, not to the pool. `SpawnWorkerStream.stream` options gain `timeoutMs`.
- **Termination ordering.** A stop requested on the main side keeps the worker alive until the group's leader has been reported as exited, so the worker reaps it. A stream that fails while the child was started (worker crash, pool disposal) makes the main side kill the whole process group, so no live member survives.
- **Spawn worker count (item 2, measurement-gated).** The spawn pool size becomes a validated provider config field `spawnWorkers` (default 2) instead of the fixed 1, with the lease limit following it, so one long command no longer pushes every following spawn to the main thread. The deadlock-avoiding main-thread fallback stays when all workers are leased.
- **Exit sweeper probe cost (item 3, measurement-gated).** Reduce the cost of absent-group probes (`kill(-pid, 0)` raising ESRCH) without changing `waitForExit` semantics or the 5% sweeper ceiling.
- **Event append compression (item 4) and cold-read adoption/freeze (item 5):** each starts with an isolated cost-benefit microbenchmark; code lands only if the projected gain is at least 0.2 percentage points of thread time and, for item 4, append order and durability tests pass. Otherwise the item is recorded as discarded with the number.
- **Items 6 (request body encoding, 0.16%) and 7 (GC, 1.3%):** no code; recorded as discarded observations.
- **Documentation.** `subprocess-local` and `bash-local` READMEs state who owns a worker-spawned command's lifetime, that the per-call `timeoutMs` is silently capped at `maxTimeoutMs` (default 600 000 ms), and that long runs need a higher `maxTimeoutMs` or `run_in_background`.
- **Measurement.** One final 120 s Host profile with the same method, recorded together with load and swap (see design.md).

No persisted format, wire, session event, or network change. No **BREAKING** change: `spawnWorkers` has a default.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `subprocess-host-responsiveness`: ADDED requirements for command lifetime independent of the pool timeout, containment on stream failure, and configurable spawn worker concurrency. Existing requirements are unchanged.

## Impact

- Code: `packages/subprocess/subprocess-local` (`spawn.ts`, `spawn-worker.ts`, `index.ts`, `exit-sweeper.ts`), possibly `packages/session/session-persistence-jsonl` and `packages/core/session` (items 4 and 5, only if their gate passes).
- Docs: `subprocess-local` and `bash-local` READMEs and JSDoc; one Agent Note for the worker-reaping constraint.
- Config: new `spawnWorkers` on the `subprocess-local` provider (default 2). `dsh-worker-pool` keeps its default 60 s timeout for every other caller.
- Tests: the three tests the card requires, plus the worker-count and sweeper tests.
