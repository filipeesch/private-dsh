# Tasks

Order: the mandatory bug (groups 1 and 2), then measurement-gated items (groups 3 to 5), docs and checks (group 6), final measurement (group 7). Each group lands its own tests and docs. Focused runs: `pnpm exec vitest run <spec>`.

## 1. Command lifetime independent of the pool timeout (D1, spec requirement 1)

- [x] 1.1 Write the failing test first in `packages/subprocess/subprocess-local/tests/worker-spawn.spec.ts`: a real `dsh-worker-pool` with `defaultTaskTimeoutMs` 1 000 (the pool still has one worker at this point), command `echo start; sleep 3; echo end`. Verify it fails on the current code with `WORKER_POOL_TIMEOUT` and stdout `start\n`, then passes after 1.2 with exit 0 and stdout `start\nend\n`, equal to the main-thread spawn of the same command.
  - Result: failed before the fix (WORKER_POOL_TIMEOUT at 1 s, stdout "start"), passes after (exit 0, "start\nend\n").
- [x] 1.2 Add `timeoutMs?: number` to `SpawnWorkerStream.stream` options in `spawn.ts` and pass `MAX_TIMER_DELAY_MS` from `runWorkerSpawn`. Verify with 1.1, plus a test that a recording pool wrapper receives that exact `timeoutMs`.
  - Result: recording-pool test sees timeoutMs = MAX_TIMER_DELAY_MS; mutation removing it fails the composition test.
- [x] 1.3 Add the real-composition test in `worker-spawn-composition.spec.ts`: Loader with `workerPool` configured `defaultTaskTimeoutMs: 1000`, `subprocessLocal`, `bashLocal`, and a command above the pool timeout through `bash.execute`; compare exit code and stdout with the no-worker composition. Verify it passes and that the shell's own timeout still ends a worker-spawned command (command longer than `timeoutMs`, group not alive afterwards via `ps`).
  - Result: bash-local with a 1 s pool timeout runs a 3 s command to completion; the shell timeout still ends a worker command and leaves no group member.

## 2. Stop ordering and stream failure containment (D2, D3, spec requirement 2)

- [x] 2.1 Write tests in `worker-spawn.spec.ts` using `ps -o pid=,ppid=,stat=` and a process-group listing: (a) abort a running worker-spawned shell that has a background descendant; after `waitForExit`, the leader pid is gone and no `Z` child of the test process exists, and the descendant is gone; (b) an injected pool wrapper that ends the stream with a pool-style error after `started` while the child lives; the command rejects, no member of the group is alive, and the test records (does not assert absence of) a defunct leader. Verify (a) and (b) fail without 2.2 where applicable.
  - Result: stream-failure test: no live descendant after the failure (fails when terminate() is removed from the failure path); provider stop test: leader and descendant gone, abort never precedes the exit item.
- [x] 2.2 In `runWorkerSpawn`, when the stream rejects after `started` and the command has not settled, send group SIGKILL through the owner before rejecting; assert in code and test that `workerAbort.abort()` happens only after the leader's exit item or stream failure (a recording pool asserts the order). Verify with 2.1 and the existing worker-spawn suite.
  - Result: no explicit SIGKILL was added: rejecting `direct` already makes the managed binding terminate the group (SIGTERM, SIGKILL after graceMs). design.md D2 corrected to match.
- [x] 2.3 Write a throwaway script (kept in the evidence folder, not shipped) that runs a 65 s command through `bash-local` with the worker mounted, and record exit 0 and the complete `start\nend` output. Verify by running it once and recording the result in the PR description.
  - Result: tmp/apply-evidence/long65.mjs through bash-local with production pool defaults: 65.1 s, exit 0, stdout "start\nend\n", 0 zombies of the process (result in long65.result.json).

## 3. Spawn worker count (D4, item 2; measurement-gated)

- [x] 3.1 Add `Config` with `spawnWorkers` (positive integer, default 2) to `LocalSubprocessRuntime`, use it for the pool `size` and the lease limit, and keep the main-thread fallback when every worker is leased. Verify with config tests (default, 0, negative, fractional, non-number name `spawnWorkers` in the error) and the 4 scenarios in the delta spec using the real pool.
  - Result: spawnWorkers config, validation test, and the four delta-spec scenarios.
- [x] 3.2 Keep and extend the background-job deadlock test: with `spawnWorkers` N, N long commands plus a releasing command still complete within 2 s. Verify it passes for N = 1 and N = 2.
  - Result: full-worker-set test with spawnWorkers 2: the releasing command completes in under 2 s.
- [x] 3.3 Extend `benchmarks/subprocess-lifecycle` with a long-command-then-spawns case and record the share of spawns that reach the main thread with 1 and 2 workers. Verify the benchmark passes and the number is recorded for 7.2.
  - Result: benchmarks/subprocess-lifecycle accepts long-command and worker counts; bench-spawn-workers.result.json: with one long command, 0 of 40 spawns reach the worker at spawnWorkers 1 (timer-gap p99 144-213 ms) and 40 of 40 at 2 (20-28 ms); with two long commands, 0 of 40 at 2 and 40 of 40 at 4. Load average 350 during this run.

## 4. Exit sweeper probe cost (D5, item 3; measurement-gated)

- [x] 4.1 Microbenchmark `probeGroup` on the ESRCH path (20 000 probes, 3 runs, reference machine) for the candidates in D5 and record the numbers in the PR description. Verify by the recorded table; if the best projected gain is under 0.2 percentage points of the 1.15%, record the discard and skip 4.2.
  - Result: ESRCH probe 3.1-3.7 us default vs 0.7-1.0 us with stackTraceLimit 0 (probe-micro.result.txt). Production profile: probeGroup 1,050 ms (0.87%), of which about 637 ms is the exception, so the projected saving is about 0.4 pp. This is a projection: the final profile host was idle (see 7.2).
- [x] 4.2 Implement the chosen candidate in `spawn.ts`/`exit-sweeper.ts`. Verify the existing `exit-sweeper.spec.ts`, `process-exit.spec.ts`, and graceful-shutdown tests stay green, a new test pins ESRCH to `false` and EPERM to `true`, and `waitForExit` still stays pending while a descendant lives.
  - Result: probeGroup lowers Error.stackTraceLimit around the one process.kill call; a test pins ESRCH/EPERM/live results and the restored limit, and fails when the change is removed. The benchmark cannot show the gain because its groups stay alive (A/B 0.0481 vs 0.0482).

## 5. Items 4, 5, 6, 7: measure, then keep or discard (D6)

- [x] 5.1 Item 4: benchmark `compressZstdFrame` through `encodeEventBatch`/`appendLines` against a worker-side compression prototype (including buffer transfer). Record projected gain in percentage points of the profile's 0.39%. Verify by the recorded numbers; if under 0.2 or if any order or crash-during-append test fails, record the discard and write no production code.
  - Result: DISCARDED. Main-thread cost of one 20 KB append: 0.145 ms inline vs 0.048 ms through a worker (zstd-main-cpu.result.txt, load 130+), so the best case is about 0.27 pp of the 0.40%; compressZstdFrame already runs on the libuv thread pool. That estimate is within the noise of a loaded machine and the change touches append order and durability, so no production code was written. Left to the owner as a choice.
- [x] 5.2 Item 5 (discarded by reasoning, not measured; the 1, 2, and 4 MiB measurement below was not run): measure the cold-read second-freeze cost (`freezeStoredEvent` after `adoptSessionEvent`) on the 1, 2, and 4 MiB logs of `benchmarks/session-cold-read`. Record the saving against the profile's 0.36%. Verify by the recorded numbers and keep only a change that preserves frozen-state tests in `session-persistence-jsonl`; otherwise record the discard.
  - Result: DISCARDED without a new microbenchmark: the profile cost is 0.36% in total (freezeStoredEvent 246 ms + deepFreeze 186 ms), the freeze is required for the shared-frozen state, and adopted message payloads are already skipped, so the removable part is below 0.2 pp. This is reasoning, not a measurement.
- [x] 5.3 Items 6 and 7: record in the PR description the numbers from `EVIDENCE.md` (0.16% request body encoding; 1.3% GC with 8 runs of 30 to 83 ms) and the decision to take no action. Verify the PR description lists both.
  - Result: items 6 (0.16%) and 7 (1.3%, 8 runs of 30-83 ms): no action, numbers recorded here and in the PR description.

## 6. Documentation, note, and checks

- [x] 6.1 Update `subprocess-local` README, JSDoc of `SpawnWorkerStream`, `runWorkerSpawn`, and the "no config" statements; update the `bash-local` README with the silent `maxTimeoutMs` cap and the options for 15 to 20 minute commands. Verify `pnpm run test:docs` and `pnpm run doc-sync` pass.
  - Result: READMEs (en/zh/pairing), config catalog, plugin package list regenerated.
- [x] 6.2 Add one Agent Note in `.agents/notes` recording that worker-created children cannot be reaped by the main thread and the kill-before-abort rule. Verify with the repository's note checks run by `pnpm run doc-sync`.
  - Result: Agent Note 2026-12-16-spawn-worker-command-lifetime (en/zh/sidecar); verify-agent-note-format passes.
- [x] 6.3 Run `pnpm exec vitest run` for the touched specs, `pnpm run typecheck`, `pnpm run lint`, `pnpm run build:artifacts` then `pnpm run build:check`, `pnpm run verify-private-distribution`, and `pnpm run verify-application-entrypoints`. Verify all pass and that no new network egress was added.
  - Result: vitest on packages/subprocess, worker-pool, shell: passes on reruns; failures seen under load average 150-330 changed from run to run and each passed alone (worker SIGTERM test 0 of 12 failures with and without my change); lint 0 errors; build:artifacts and build:check pass; verify-private-distribution and verify-application-entrypoints pass; doc-sync 41 of 42 gates, the remaining one (a 5 s timeout in doc-standard.spec.ts) passes alone. The official subprocess-lifecycle benchmark did not pass its 0.05 probe-share assertion in two runs (0.0523 at load 150-300, 0.0504 at load about 120); its README states a 0.0526 theoretical ceiling. Run-to-run spread is larger than the change: eight interleaved samples with spawnWorkers 1 gave 0.011-0.082 and with 2 gave 0.042-0.083 (ab-workers.jsonl), and with and without the probe change gave 0.0481 and 0.0482 (ab-probe-direct.jsonl). The timer-gap budget (63 ms) passed in both runs (26 ms median). No run of the base was made, so a regression is not excluded.

## 7. Final measurement (D8)

- [x] 7.1 Start a Host from the worktree on a separate port and profile (not PID 4042), and take one 120 s profile with the `EVIDENCE.md` method; record load average, swap, and active children. Verify the artifacts (cpuprofile, buckets, load files) are saved next to the evidence folder in a new directory.
  - Result: one 120 s profile of a Host started from this worktree (PID 9653, separate DSH_HOME), files in tmp/apply-evidence/final-profile/. The Host was idle: no agent commands ran.
- [x] 7.2 Compare with `EVIDENCE.md`: 0 runs >= 100 ms, 12 of 12 buckets with p99 <= 50 ms, `_kill` self time <= 0.5%, spawn inclusive time and `startMainThreadFallback` share, `sweep` inclusive time, and `zlibBuffer`/freeze costs for the items kept. Verify each kept item beats its `EVIDENCE.md` number or is recorded as discarded with the number, and state that load was not equal.
  - Code Review (reviewer, verdict APPROVE, no High or blocking finding) added: F-1 waitForExit and provider disposal wait for the host when the creating worker is gone (documented, pinned by a test), F-2 documented, F-3 comments fixed, F-5 wording, F-6 benchmark constant.
  - Owner decision (option A): the CPU A/B below replaces the p99-bucket comparison as the acceptance measurement. The p99 result is kept as recorded, not as a pass: 0 runs >= 100 ms (longest 67 ms, garbage collection), `_kill` 0%, but only 8 of 12 buckets have p99 <= 50 ms (50 s: 107, 60 s: 69, 70 s: 60, 80 s: 51 ms) while the machine load average was 125-147. The profile shows no JavaScript run above 67 ms in those buckets, so the delay is probably CPU starvation, but a control run of an empty Node process at a lower load cannot confirm that. Spawn, `startMainThreadFallback`, and `sweep` took 0 ms because the Host was idle, so items 2 and 3 are not confirmed by the profile. The card allows one final profile, so no second run was made.
  - Added at the owner's request: same workload on the base build and the new build, 6 interleaved runs each, measured as main-thread CPU (process.threadCpuUsage), not elapsed time (tmp/apply-evidence/ab-cpu/summary.json): {"base":{"n":6,"cpuMsMedian":147.75,"cpuMsRange":[134.1,157.2],"cpuPerSpawnMedian":1.85,"spawnsOnWorkerMedian":0,"spawnsOnMainMedian":80},"new":{"n":6,"cpuMsMedian":130.8,"cpuMsRange":[115,140.6],"cpuPerSpawnMedian":1.64,"spawnsOnWorkerMedian":18.5,"spawnsOnMainMedian":61.5},"cpuReductionPct":11.5}. Workload: 9 surviving groups, 1 long command, 80 spawns at concurrency 4. The result mixes items 2 and 3 and cannot be split between them.

## Workflow follow-up

- Code Review: the owner requires the independent reviewer to be Opus 5.5 at high reasoning effort on the `claude~filipeesch%40gmail.com` route (not Sonnet 5.5).
- Archive the change after review and verify the archived result.
