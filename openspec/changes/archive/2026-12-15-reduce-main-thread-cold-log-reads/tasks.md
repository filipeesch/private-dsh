# Tasks

## 1. Time-sliced cold decode

- [x] 1.1 Add a validated `readSliceBudgetMs` field (default 8) to the `session-persistence-jsonl` `Config`, replace `ZSTD_DECODE_YIELD_INTERVAL_MS`, and yield inside `readZstdPrefix` and between validate and freeze steps; verify with a unit test that an invalid value fails at load and that the sliced result equals the unsliced result on the torn-tail, unknown-event, and large fixtures.
- [x] 1.2 Add a main-thread occupation test using `monitorEventLoopDelay` or timer drift over a deterministic 24,000-event log with the worker disabled; verify the longest synchronous run is at most 16 ms on the reference machine and recorded in the report.
- [x] 1.3 Update the package README and JSDoc for the new field (English and Chinese per `docs/AGENTS.md`) and verify `pnpm run test:docs` passes.

## 2. Worker-pool and loop-health services

- [x] 2.1 Create the new package group and the `worker-pool` Service Definition, provider, typed errors, and `Config` (global ceiling, defaults) following the capability-seam roles; verify `pnpm run typecheck` and the registration appears in the bundle `cordis.patch.yml`.
- [x] 2.2 Implement `run`, queueing, key serialization, abort of queued and running calls, per-call and idle timeouts, `resourceLimits`, worker replacement, and disposal; verify unit tests cover every spec scenario with 100% per-file coverage.
- [x] 2.3 Implement `stream` with batch size and a bounded credit window; verify a slow-consumer test shows the worker pausing and in-flight batches bounded.
- [x] 2.4 Reuse the `migration-verifier.ts` entry-spawn pattern (tsx bootstrap from source, built `.cjs` in distribution) through the pool and add a built-worker test; verify `verify-application-entrypoints` and the build-only worker checks still pass.
- [x] 2.5 Add a sample worker module and a test that mirrors the Kanban case (a pure function over a batched input in a separately bundled entry resolved by file URL); verify it runs outside the repository's tsconfig paths.
- [x] 2.6 Implement `loop-health` (sliding windows, memory and major-GC figures, one local warning per slow window, configuration validation, disposal); verify deterministic tests that block the loop for a controlled time and assert maximum, p99, and a single warning.
- [x] 2.7 Document both packages (README per package, group README, `packages/README.md` table, `docs/architecture.md` entry) in English and Chinese; verify `pnpm run doc-sync`.

## 3. Worker-backed cold read

- [x] 3.1 Add `workerReadThresholdBytes` and `workerBatchEvents` to the persistence `Config` and inject `workerPool` as an optional service; verify configuration validation tests.
- [x] 3.2 Implement the worker handler that decompresses frames and parses rows into batches, and the main-thread consumer that feeds rows through the shared validation, `validateStoredEvents`, and `freezeStoredEvents` per batch; verify equality of events, `tornTruncateTo`, and `recoveredTail` against the sliced path on every fixture.
- [x] 3.3 Implement cancellation, typed start-failure fallback with a local warning, and failure after the first batch as a read failure; verify tests for abort mid-transfer, worker crash, and start failure.
- [x] 3.4 Measure main-thread CPU for the 35 MB reference log offline (same probe as Explore) and record before/after in the change notes; verify at most 200 ms of main-thread CPU and no gap above 16 ms.

## 4. session-query frozen delivery and byte-bounded cache

- [x] 4.1 Return frozen persisted events from `SessionCorpus.load` and `readSession` while keeping header clones and live snapshots detached; update `session-log-export` and `tool-session-query` and verify their tests.
- [x] 4.2 Add `preparedSessionCacheBytes` to the `session-query` and `session-query-sqlite` configuration and implement byte-aware LRU eviction that respects pins; verify unit tests for the two-large-logs and pinned-entry scenarios and configuration validation.
- [x] 4.3 Update README and JSDoc (English and Chinese) and verify `pnpm run doc-sync`.

## 5. Prompt reuse

- [x] 5.1 Cache `renderToolsSdk` output per tool-registry version and program format with invalidation on any registration or schema change; verify a test that compares the cached string with a full recomputation across a registration change.
- [x] 5.2 Reuse unchanged `assemble` section text and share one string reference between agents with equal inputs; verify a test and a heap-sample comparison for six agents, and verify `pnpm run test:snapshot` replays are unchanged.

## 6. Regression gate and acceptance

- [x] 6.1 Add `benchmarks/session-cold-read` following `benchmarks/AGENTS.md`: deterministic synthetic fixture of at least 24,000 events from reviewed constants, compiled worker, `recordTimings` for the longest main-thread run and total wall time, `recordPeakMemory`; verify `pnpm run test:bench` for the file passes.
- [x] 6.2 Run `pnpm run verify-private-distribution`, `typecheck`, `lint`, `duplication`, `hygiene`, the affected package tests and `test:coverage`, then `build:artifacts` followed by `build:check`; verify all pass.
- [x] 6.3 Deferred by explicit owner approval on 2026-12-15 (see notes.md, "Deferred verification"): the live-Host profile on this branch is not part of this delivery; verify the deferral is recorded in notes.md and the acceptance figures are listed under Workflow follow-up.
- [x] 6.4 Record each finding's outcome in the change notes: `checkpoint`, `enqueueLive`, `findLog`, `rejectLegacyFlatArtifact` (measured, no action unless above 0.5%), SQLite (not mounted), memory origin (partly explained, off-heap share unexplained); verify the notes cite the Explore evidence directory.

## Workflow follow-up

- DEFERRED verification (owner-approved 2026-12-15, original task 6.3, not performed and not passing): restart the Host on the reviewed code with the owner's authorization and repeat the Explore attach profile (30 s with six or more agents and 120 s) with the same scripts. Acceptance figures still unproven on a live Host: cold-read synchronous run at most 16 ms, p99 event-loop delay at most 50 ms in 30 s windows, `assemble` plus `renderToolsSdk` at most 0.3% of the 120 s window; Explore baseline 324 ms run, 0.76%, p99 14 to 46 ms.
- Archive the change after code review and the acceptance profile are complete.
- Verify the archived result.
