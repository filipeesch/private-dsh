# Change notes

Outcomes recorded while applying `reduce-main-thread-cold-log-reads`. Evidence lives outside the repository: the Explore evidence directory `.verification/perf-investigation/dsh-explore-2026-12-15/` and `FINDINGS.md` in the Kanban checkout, and the Apply probes in `.verification/perf-investigation/dsh-apply-2026-12-15/` (`real-log-probe.mjs`, `worker-samples.jsonl`, `prompt-share-heap.mjs`, `clone-probe.mjs`).

## 3.4 Reference log, offline (35.3 MB compressed, 13,813 events, 110.5 MB raw)

The probe opens a copy of the real log through the built `session-persistence-jsonl` and records main-thread thread CPU, the longest synchronous segment between yields, and timer drift. It ran with the machine under heavy external load (load average 12 to 70), so timer drift is noisy; thread CPU is the stable figure.

| Path | Main-thread CPU | Longest sync run (thread CPU) | Wall |
|---|---|---|---|
| Explore baseline (yield every 500 ms) | 297 to 585 ms decode and scan, up to 324 ms in one run | 324 ms | n/a |
| Sliced, no worker (8 ms budget) | 311 ms | 13.7 ms | 320 ms |
| Worker, batches of 500 | 185 to 200 ms (median 192 ms, 5 samples) | 12.3 to 20.1 ms (median 14.2 ms) | 411 to 817 ms |

Worker-path main-thread CPU is at most 200 ms in 4 of 5 final samples (max 222 ms in the loaded one). The longest synchronous run is at most 16 ms in most samples; the 19 to 20 ms samples coincide with machine load spikes, and the benchmark records the median.
Two defects found and fixed by this measurement: (1) validation and freezing of the worker-delivered events ran in one 150 to 180 ms run, so the worker consumer now yields on the slice budget between items; (2) `freezeStoredEvent` re-walked messages that `adoptSessionEvent` had already frozen, so it now skips frozen subgraphs.
Batch size 100, 200, and 500 gave equivalent results; 50 was slower. The default stays 500.
Peak RSS of the probe process is 400 to 640 MB for the worker path against about 370 MB for the sliced path (the worker holds the raw buffer and a parsed copy until each batch transfers).

Deterministic benchmark (`benchmarks/session-cold-read`, 24,000 events, five fresh processes, median): sliced longest run 10.6 to 11.8 ms, wall 46 to 63 ms; worker longest event-loop delay 7.7 to 12.1 ms, main-thread CPU 47 to 75 ms, wall 97 to 152 ms. One run on a heavily loaded machine (load 60 to 70) produced a 52 ms worker median and failed the 40 ms budget, which passed on both reruns; the budget is the CI-scaled 16 ms expectation.

## 5.2 Prompt text sharing

`assemble` keeps one retained reference while a section provider keeps returning the same string; function providers still run on every assembly because their inputs can live in plugin state outside the assembly context, so a context-equality cache was rejected. Heap sample, six agents sharing one 200 kB section text: 1 retained string node when one prompt service serves all agents, 6 when each agent has its own service. `renderToolsSdk` is cached by registry version, program format, and visible definition identity; a test compares the cached text with a fresh recomputation across a registration change. `pnpm run test:snapshot` replays are unchanged (253 passed; one earlier run failed a `background-wait-steer` summary that depends on kill timing in `tool-bash`, which this change does not touch, and passed on rerun).

## 6.4 Finding outcomes

| Finding | Outcome |
|---|---|
| `checkpoint` (`session-projection`, 91 ms in 120 s) | Measured, no action. The per-row clone of a small state costs about 8.5 microseconds in the probe, so it stays below the 0.5% threshold. |
| `enqueueLive` clone (30 ms in 120 s) | Measured, no action. An 8 KB message clones in about 2.2 microseconds; 13,813 events cost about 31 ms. |
| `findLog`, `rejectLegacyFlatArtifact` | Filesystem stat cost; not reproduced above 0.5% in the Explore profile and not changed. |
| SQLite session index | Not mounted: the base and web bundles mount it with `openAt: never`, so `observeLive` does not run. No change. |
| Memory | Partly explained. The cold cache is not a large retainer; the new byte bound (`preparedSessionCacheBytes`, default 256 MiB, 4x expansion) is a safeguard. About 1.8 GB of RSS outside the JS heap is still unexplained and is deferred. |

## Not verified in this change

- 6.3 (real Host profile on this branch): requires restarting the Host on this branch with the owner's authorization; it has not been run. The acceptance numbers (cold read at most 16 ms, p99 at most 50 ms in 30 s windows, `assemble` plus `renderToolsSdk` at most 0.3% of 120 s) are covered only by the offline probes and the benchmark above.
- The 35 MB reference log was read from the owner's local `~/.dsh/sessions` copy by an offline probe; it is not committed.

## Deferred verification (owner decision, 2026-12-15)

Task 6.3 (live-Host profile on this branch) was NOT run. The owner was asked in Code Review whether to authorize a Host restart on the branch or to defer, and explicitly chose to defer it ("Adiar a tarefa 6.3 com aprovação explícita"). The deferral is approved for this delivery only; it is not a passing result.

Unproven on a live Host with six or more agents:
- longest synchronous run attributable to a cold log read at most 16 ms (Explore baseline 324 ms);
- p99 event-loop delay at most 50 ms in 30 s windows (baseline 14 to 46 ms per 10 s bucket, 216 ms in the worst bucket);
- `assemble` plus `renderToolsSdk` at most 0.3% of a 120 s window (baseline 0.76%).

Evidence that exists instead, and what it does not prove: the offline probe on the 35.3 MB, 13,813-event real log at machine load about 19 measured 204 to 224 ms main-thread CPU and a 12.8 to 20.5 ms longest synchronous run on the worker path (targets 200 ms and 16 ms, so at the limit and load-sensitive), 329 to 350 ms on the sliced path; the 24,000-event benchmark measured a 10.6 to 11.8 ms sliced longest run. These do not replace the live-Host profile the owner required.
