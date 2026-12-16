# Tasks

Order follows dependency and measured impact (design.md decisions D1 to D10). Each group lands its own tests and docs. Run focused tests per group (`pnpm exec vitest run <spec>`), then typecheck of the touched packages; broader gates are in group 10.

## 1. Shared exit sweeper (D1, spec `subprocess-host-responsiveness`)

- [x] 1.1 Read `subprocess-local/src/linux-scope.ts` (`waitForExit`, ~line 515) and `windows-job.ts` (~line 120); record in the PR description whether either has a polling loop of the same kind and change it only if it does. Verify by a one-paragraph finding in the task notes and, if changed, a test.
- [x] 1.2 In `spawn.ts` make `fallbackOwner.alive()` return true without `process.kill` while the direct child has not settled, and move the post-settlement wait into one provider-owned sweeper (one pending timer, one sweep at a time). Verify with a unit test using injected kill and clock: zero probes for ten simulated seconds with a live leader, and exactly one pending timer with nine surviving groups.
- [x] 1.3 Schedule the next sweep at `max(15 ms, 19 x lastSweepDuration)`, cap the interval by age since the leader settled at 250 ms, and trigger an immediate sweep from `terminate`, provider disposal, and `terminateForHostExit`. Verify with injected-clock tests for slow sweep (20 ms gives >= 380 ms), fast sweep (>= 15 ms), and immediate sweep on terminate; existing graceful-shutdown and `waitForExit` tests in `subprocess-local` stay green.
- [x] 1.4 Add a REAL-composition test that loads `subprocess-local` through the Loader, spawns a leader that exits while a descendant lives, and asserts `waitForExit` stays pending, resolves after the descendant exits, honors abort, and that disposal kills a TERM-ignoring child after grace. Verify the spec passes under `vitest` and leaves no child process.
- [x] 1.5 Update the `subprocess-local` README and JSDoc of the exit observer and the cadence rule (`sleepTick` comment at `spawn.ts:82-90`). Verify `pnpm run test:docs` passes for the package.

## 2. Watchers outside the Agent context (D2, spec `skill-watcher-lifetime`)

- [x] 2.1 Write the failing retention test first: an Agent triggers a skill root watcher for a missing root (watchFile ancestor mode) and for an existing root (chokidar); after disposing the Agent and Session and `gc()`, a `WeakRef` to the Agent must be cleared. Verify it fails on the current code for the ancestor mode (and record whether chokidar also fails).
- [x] 2.2 Create watchers in `openAncestorWatcher` and `openRootWatcher` under `ctx.agents.withoutInitiator` (optional `ctx.get('agents')`; direct call when absent). Verify the test from 2.1 passes for every watcher kind that failed and that the existing `skill-filesystem` suite is green, including the provider-disposal and Agent-ends scenarios.
- [x] 2.3 Add a REAL-composition test (Loader, `skill-filesystem` with `agents`) that adds a skill file after the creating Agent ends and asserts the catalog updates and that disposing the provider closes all watchers. Verify the test passes.
- [x] 2.4 Update the `skill-filesystem` README and JSDoc with the rule that watchers do not start in an Agent's async context. Verify `pnpm run test:docs`.

## 3. Byte-bounded live tool results (D3, spec `live-tool-result-retention`)

- [x] 3.1 Add `maxBytesPerSession` (default 8 MiB) and `maxBytesTotal` (default 48 MiB) to `SessionToolResults` `Config` with positive-safe-integer validation. Verify with config tests (defaults, zero, negative, fractional, unsafe).
- [x] 3.2 Track UTF-8 JSON byte size per stored value at insertion in `tools/result`, keep per-Session and global insertion order, evict oldest-first until both bounds hold, skip retention of a value over the per-Session bound, and keep existing count eviction and follower notification. Verify with tests for tiny, exact, and oversized values, multibyte strings, cross-Session global eviction, and the `seq` re-keying path in `session/event`.
- [x] 3.3 Release bytes on Session disposal and service disposal and notify followers of evicted results. Verify with tests that bytes freed by disposal stop counting toward the global bound and that `watch` reports `available: false` for an evicted and an oversized result.
- [x] 3.4 Update the `ui-trajectory` README and JSDoc (Config fields, eviction order, the fact that `before`/`after` live only here). Verify `pnpm run test:docs` and `pnpm run verify-client-ui-i18n` unaffected.

## 4. Session locator and legacy probe (D4, spec `session-log-lookup`)

- [x] 4.1 Remove `rejectLegacyFlatArtifact` from `findLog`; confirm `ensureRootEncoding`/`listSessionDirs` still refuse a legacy flat artifact before any lookup (add the test if absent). Verify with a test that opens a session in a root holding a legacy flat artifact and gets the legacy-layout error.
- [x] 4.2 Add a bounded `SessionId -> project directory` cache filled by `list()` and full scans, a one-`readdir` hit path, and a full-scan fallback on ENOENT or any miss that refreshes the cache and keeps duplicate-id detection. Verify with tests counting `readdir` and `open` calls: a known session in a 160-project root performs at most one `readdir` on the second lookup; a moved directory falls back; two directories with one id fail on a full scan; abort is honored.
- [x] 4.3 Update `session-persistence-jsonl` README and the JSDoc of `findLog`/`resolveCurrentLog` (cache scope and the duplicate-id note). Verify `pnpm run test:docs`.

## 5. Cold read: slicing, indexed comparison, threshold (D5, D6, spec `session-cold-read`)

- [x] 5.1 Replace `isDeepStrictEqual` in `Relationships.span` (`session-format-v3-to-v4/src/relationships.ts`) with an indexed comparison of the surface slice and `shadowedSeqs`. Verify the existing relationship tests pass unchanged and a new test proves a mismatched list in any position still fails.
- [x] 5.2 Read `session-format/src/catalog.ts` `finishDecoder`/`decoder.finish` and the restore `finish`; record whether they are linear in event count and slice them if they are. Verify with the 131-compaction log that no synchronous run inside `finish` exceeds the budget, or record the measured cost and why it is bounded.
- [x] 5.3 Expose the v4 relationship validators as an accept-per-event object with `finish()` (same checks, same errors) and drive it from `finishZstdPrefix` in `readSliceBudgetMs` slices with `scheduler.yield` and the abort signal, for both the main-thread and worker paths. Verify with equivalence tests (valid, torn tail, corrupt, invalid relationship, unknown required event type, abort between slices) comparing results and error text with the unsliced result.
- [x] 5.4 Lower `DEFAULT_WORKER_READ_THRESHOLD_BYTES` to 1 MiB, update the config JSDoc and README defaults. Verify tests that a 1.2 MiB log takes the worker path and a 0.8 MiB log takes the sliced path with identical events.
- [x] 5.5 Add a slicing test with a synthetic log of at least 100 compactions asserting no synchronous run over the budget plus the unsliced equality. Verify it passes on both paths.

## 6. Cache default (D7, spec `session-cold-read`)

- [x] 6.1 Set `SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_BYTES` to 64 MiB in `session-query/src/config.ts` and the matching default in `session-query-sqlite`; update JSDoc "Defaults to 67108864", READMEs, and tests that pin 268435456. Verify the config tests and `pnpm run test:docs`.

## 7. Spawn in a worker thread (D8, spec `subprocess-host-responsiveness`)

- [x] 7.1 Build the prototype first: a `spawn-worker` module in `subprocess-local` run through `dsh-worker-pool` (pool size 1) that starts the child with the production options and reports started/pid, output chunks, and exit. Verify with the contention benchmark from 9.2 that the main-thread timer-gap p99 with the worker is at most 25 ms where the main-thread spawn is above 39 ms; if the prototype cannot meet it, stop and record the measurement as the reason to drop this group (D8).
- [x] 7.2 Wire the worker spawn into `spawnSubprocess` for the fallback containment mode and specs whose stdio is ignore, `{ data }`, or collect without a control pipe; keep `OutputCollector`, spill, `terminate`, grace, abort, and `terminateForHostExit` on the provider; fall back to the main-thread spawn with one warning when the worker is unavailable. Verify with lifecycle tests run against both paths: output and exit status, signal exit, abort before the child starts, abort while running, grace then SIGKILL, host exit, spill, worker failure fallback.
- [x] 7.3 Add a REAL-composition test through `shell/bash-local` (Loader) that runs a command via the worker path and compares collected output and status with the main-thread path. Verify the test passes and no child survives.
- [x] 7.4 Update `subprocess-local` README and JSDoc (which specs use the worker, fallback, and the process-ownership rule). Verify `pnpm run test:docs`.

## 8. Gateway serialization diagnostic (D9, spec `gateway-stream-diagnostics`)

- [x] 8.1 Time `JSON.stringify` in `stream-server.ts` `send()` and log one warning per endpoint per minute above 50 ms with the endpoint and byte size; frame content and delivery order unchanged. Verify with tests using an injected clock and logger: one warning for ten slow frames in a minute, none under 50 ms, the frame delivered unchanged.
- [x] 8.2 Update the `api/gateway` README and JSDoc for the warning. Verify `pnpm run test:docs`.

## 9. Guards and notes (D10)

- [x] 9.1 Extend `benchmarks/session-cold-read` with deterministic synthetic logs at 0.5, 1, 2, and 4 MiB and one with at least 100 compactions, both paths, asserting longest synchronous run and main-thread CPU with reference-machine expectations separate from the CI scaling. Verify `pnpm run test:bench` (the cold-read files) passes locally and records timings and peak RSS.
- [x] 9.2 Add `benchmarks/subprocess-lifecycle`: background CPU load scaled to the core count, nine surviving four-member groups, 40 spawns, asserting the main-thread timer-gap p99 and the share of time in exit probing. Verify the benchmark passes locally and fails when the shared sweeper and worker spawn are disabled (run once with the old behavior to prove it rejects the bad case).
- [x] 9.3 Write one Agent Note (watchers and long-lived resources do not start in an Agent's async context; byte bound for live tool results with the reason the log cannot supply the value). Verify it follows `.agents/notes/README.md` and `pnpm run test:docs`.

## 10. Integration and acceptance

- [x] 10.1 Run the focused tests of every touched package, then `pnpm run build:artifacts` and `pnpm run build:check`, `pnpm run lint`, `pnpm run typecheck`, `pnpm run doc-sync`, `pnpm run verify-private-distribution`, and `pnpm run verify-application-entrypoints`. Verify all pass and that no new network egress appears in the private-distribution report.
- [x] 10.2 Update any snapshot or SDK expected outputs affected by the changed defaults or messages (`pnpm run test:snapshot`, Python/TypeScript SDK expectations per AGENTS.md). Verify no unrelated snapshot diff.
## Post-merge acceptance measurement (owner-approved deferral)

The owner decided on 2026-12-16 (answer "A. Aceitar medir depois do merge") that tasks 10.3 and 10.4 are measured after the change is merged and deployed, because the only live Host runs the base revision and restarting it would end the owner's agents and sessions. The deferral covers only these two measurements; every other acceptance check was completed before merge. These bullets are reference information outside tracked task progress, and the targets they name are unchanged.

- 10.3 (deferred, owner-approved): Repeat the live profile by the method in design.md against a Host running the new code (same 120 s window, record load average, swap, active agents, date) and compare with the baseline table: `_kill`, findLog, long-run categories, `finish()` runs, gateway warnings, bucket p99 values. Save profile and report under `.verification/perf-investigation/dsh-after-2026-12-15/`. Verify each target in the baseline table is met or the shortfall and its cause are recorded; the p99 bucket criterion is reported but informative.
- 10.4 (deferred, owner-approved): Measure memory through the inspector with `HeapProfiler.collectGarbage` before reading: `heapUsed`, `StatWatcher` count, and retained `SessionToolResults` bytes with the same agent load, no full heap snapshot. Verify `SessionToolResults` < 50 MB and `heapUsed` < 2.0 GB or record the shortfall; leave the full snapshot confirmation to the owner.
- If a target is not met, open a correction card; the baseline table in design.md stays the comparison reference.

## Workflow follow-up

- Review the PR against the proposal, specs, and the live-profile comparison before archive.
- Archive the change after review and sync the new capability specs and the `session-cold-read` delta.
- Hand the Kanban `runCoordinationPlan` finding (`structuredClone`, 28 runs, 30 s) to the Kanban card; it is not part of this change.
