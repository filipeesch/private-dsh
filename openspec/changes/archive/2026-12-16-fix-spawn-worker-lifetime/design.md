# Design

## Context

See proposal.md for motivation and the evidence folder named there; nothing is re-measured here except the final profile.

Code facts (read at the merge of PR #14 on master):

- `spawn.ts` `runWorkerSpawn` iterates `pool.stream('spawnProcess', request, { batchSize: 1, signal })`. `worker-pool` `WorkerStreamOptions.timeoutMs` defaults to the pool's `taskTimeoutMs` (60 000 ms); on expiry `failRunning(call, WORKER_POOL_TIMEOUT, terminate = true)` terminates the worker thread. The `SpawnWorkerStream` interface in `spawn.ts` does not expose `timeoutMs`.
- The child is created by `spawn-worker.ts` inside the worker thread, so that thread's libuv loop is the only one that calls `waitpid` for it. Node has no API to reap another thread's child.
- Isolated experiment (Node 24.21, macOS 25.6, run during Explore): a detached child of a worker that is terminated while the child lives becomes `Z` after it dies and stays `Z`; if the group is killed while the worker is still alive and the worker is terminated afterwards, no zombie remains.
- `LocalSubprocessRuntime` creates the pool with `size: 1`; `acquireWorker` is a counter (`workerSpawnActive > 0` sends the spawn to `startMainThreadFallback`). The provider currently documents "no config".
- `bash-local` `clampTimeout` silently caps a per-call `timeoutMs` at `maxTimeoutMs` (default 600 000 ms); `timeoutMs` default is 120 000 ms. `run_in_background` has no timeout.
- Probe cost: `probeGroup` calls `process.kill(-pid, 0)`; Node builds an `ErrnoException` (with stack) on every ESRCH. A micro-run during Explore gave 3 to 6 us per probe with the default stack limit and about 1 to 3 us with `Error.stackTraceLimit = 0` (noisy; the task below repeats it properly).

## Goals / Non-Goals

**Goals:**
- A healthy command is never ended by a worker-pool limit; its lifetime is the spec `signal`, `graceMs`, and the caller's timeout.
- Every stop that the provider initiates reaps the leader; a stream failure never leaves a live group member.
- Items 2 to 5 land only if their own measurement shows at least 0.2 percentage points of thread time, otherwise they are recorded as discarded with the number.

**Non-Goals:**
- Reaping a leader whose worker thread died on its own or was terminated by the pool (not possible from JavaScript; recorded as residual risk).
- Kanban `structuredClone`, `dsh-subscriptions`, gateway, Linux scope and Windows Job paths.
- Changing the `bash` tool timeout defaults or caps (documenting only).
- Any change to the persisted log format.

## Decisions

**D1. Pass `timeoutMs: MAX_TIMER_DELAY_MS` to `pool.stream`.** `MAX_TIMER_DELAY_MS` (2 147 483 647 ms, from `dsh-timeout`) is the largest valid timer delay and is already used to validate `graceMs`. It is a protocol constant, not a tunable: the owner decision is that the lifetime belongs to the spec and the tool, not the pool. `SpawnWorkerStream.stream` options gain `timeoutMs`. Alternatives: a configurable ceiling (rejected: another key with no caller who needs it; the bash tool already caps at `maxTimeoutMs`); no timeout argument but a larger `defaultTaskTimeoutMs` on the pool (rejected: it would change every other pool user, and the timeout would still apply to the stream).

**D2. Stop ordering that lets the worker reap the leader.** Provider-initiated stops (`terminate`, abort, disposal, grace SIGKILL) already signal the group from the main thread and then wait for the leader's `exit` item before `done` settles; only afterwards `releaseOnSettle` aborts the stream. The change makes this an explicit invariant with a test: the stream is aborted only after the leader's `exit` item, never while the leader is alive. When the stream fails after `started` (crash, disposal, pool error) and the command has not settled, `runWorkerSpawn` rejects `direct`; the managed binding reacts to that rejection by terminating the whole group (SIGTERM, then SIGKILL after `graceMs`), so no member of the group survives. A test removes that reaction and fails. Alternative: a main-thread reaper (rejected: impossible, see Context).

**D3. Test (b) wording.** The card asks for "no `<defunct>` child after timeout or abort". The two cases differ: after a provider-initiated stop or abort there is no defunct leader (asserted with `ps`); after an injected stream failure (a test pool wrapper that ends the stream with the pool's timeout error while the child lives) there is no live group member (asserted with `ps`), but the leader may remain defunct until Host exit. The group probe reports a group whose only member is a defunct leader as present (EPERM on macOS), so `waitForExit()` for that command stays pending until Host exit and provider disposal waits for its shutdown deadline. The test asserts exactly this, and the README and the Agent Note state it.

**D4. `spawnWorkers` (default 2), measurement-gated.** A validated `z.number().int().min(1)` field on the provider `Config`, used for both the pool `size` and the lease limit (a counter compared to `spawnWorkers` instead of `> 0`). Any value is bounded by the worker-pool `maxWorkers` ceiling, which rejects an oversized pool when the provider first creates it (at the first worker spawn, not at load); that failure surfaces as the one worker-fallback warning, and every spawn then starts on the main thread. Each worker costs a thread with its own memory limits (256 MB old-generation default) only while alive; idle workers exit after the pool's idle timeout. The background-job deadlock stays covered: with every worker leased the spawn runs on the main thread, and the existing test for that case is extended to the N-worker case. The README sentence "no config fields" is updated. The final profile decides whether it stays: below 0.2 percentage points of thread time, the default returns to 1 only if the owner wants that; the field stays because it is a tunable by repository rule.

**D5. Exit sweeper probe, measurement-gated.** Candidates, cheapest first: lower `Error.stackTraceLimit` around the probe call; probe only a group whose leader `kill(pid, 0)` already failed; reuse one probe result across handles that share a sweep. The chosen one must keep `waitForExit` resolving only on an empty group and keep `EXIT_SWEEP_COST_MULTIPLIER` (5% ceiling). A microbenchmark of `probeGroup` on the reference machine (ESRCH path, 20 000 probes) decides; keep if the saving projects to at least 0.2 percentage points on the profile's 1.15%.

**D6. Items 4 and 5: measurement before code.** For item 4, benchmark `encodeEventBatch`/`appendLines` on a real batch distribution with and without a worker-side compression, including buffer transfer, append ordering, and a crash-during-append check; keep only if the saving is at least 0.2 percentage points and the order and durability tests pass. For item 5, count the cost removed per cold read from avoiding a second freeze pass (`freezeStoredEvent` after `adoptSessionEvent` has frozen the message) and keep only if at least 0.2 percentage points. Both are expected to be discarded; the discard is recorded with the measured number.

**D7. Documentation and note.** The reaping constraint (worker-owned children, the experiment above) is durable rationale and goes into one Agent Note and the `subprocess-local` README. The `bash-local` README states the silent cap and the `maxTimeoutMs`/`run_in_background` options for 15 to 20 minute commands.

**D8. Final measurement.** One 120 s profile with the same method as `EVIDENCE.md` (SIGUSR1, Profiler sampling 1 ms, `monitorEventLoopDelay` buckets of 10 s, `process._debugEnd()` at the end, forced GC before memory reads), taken on a Host started from this worktree on a separate port and profile, not the production Host (PID 4042 stays untouched). Load average, swap, and active children are recorded; the report states the load is not equal to the 09:34Z window, so comparisons use CPU time, run counts, and ratios. Gates: 0 runs >= 100 ms, 12 of 12 buckets with p99 <= 50 ms, `_kill` self time <= 0.5%, plus per-item gains for the items kept. The 65 s production-path check runs once through `bash-local` with the worker mounted (script), not as a 65 s CI test.

## Risks / Trade-offs

- [A worker that dies on its own leaves a defunct leader] → no live group member (D2) and documented; the Host reaps it only at exit. The old 13-zombie population cannot be attributed (the card says so); the fix removes the one proven cause.
- [A command without any timeout now holds a worker indefinitely] → the shell executor and `run_in_background` own its lifetime; `spawnWorkers` above 1 reduces the main-thread spill; provider disposal still terminates and joins live ranges.
- [Two workers raise idle memory] → idle workers are reclaimed by the pool idle timeout; the heap target (1.15 GB) is re-read in the final profile.
- [Item 3 changes error handling in a hot path] → existing sweeper and graceful-shutdown tests stay unchanged; new test pins ESRCH and EPERM results.
- [Machine load differs from the baseline] → ratios and counts only, stated in the report.
- [Silent cap surprise for 15 to 20 minute commands] → documented, no behavior change; the owner may raise `maxTimeoutMs` in `cordis.yml`. Whether the model should be told about the cap in the tool description is not changed here.

## Migration Plan

No persisted data, wire, or event changes; `spawnWorkers` has a default, so no config edit is required. Rollback: revert the commit. Pool, abort, and fallback behavior keep their current error classes.
