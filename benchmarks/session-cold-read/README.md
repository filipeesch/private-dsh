# Session cold-read benchmark

English | [中文](README.zh.md)

## Summary

This benchmark opens a deterministic 24,000-event current-generation Zstandard Session log in fresh Node processes. It runs the sliced main-thread path with the worker path disabled and the worker-backed path with `workerReadThresholdBytes: 1`, recording the median longest main-thread run, median total wall time, main-thread CPU time, and peak RSS through the shared benchmark report. The measured conditions are the Host main thread's longest synchronous run (thread CPU for the sliced path, event-loop delay for the worker path), total read wall time, and process peak memory.

## Workload and budgets

The base fixture is generated inside each fresh worker process and contains 24,000 events: 12,000 completed turns of `turn/start` and `turn/end`. Extended fixtures add deterministic synthetic logs targeting 0.5, 1, 2, and 4 MiB of compressed Zstandard size (incompressible deterministic user-message payloads) and one log with 100 compactions over a 1,500-entry surface. Both the sliced and worker-backed paths run each fixture; the base scenario runs five samples and each extended fixture two samples in separate plain-Node child processes with explicit GC. Reference expectations are 16 ms for the longest main-thread run in every scenario, 200 ms main-thread CPU for the base worker-backed read, and 60, 120, 240, 480, and 200 ms main-thread CPU for the 0.5, 1, 2, 4 MiB and compaction fixtures; base total wall budgets are 250 ms sliced and 500 ms worker-backed, and extended fixtures use a 1,000 ms wall budget. CI applies the shared two-CPU scale and variance headroom. The worker module must be compiled to `benchmarks/.dsh-build/session-cold-read/cold-read.worker.js` and workspace packages must resolve to built `lib` entries before running.

## Running

Run the compiled benchmark with the repository benchmark launcher:

```sh
pnpm run test:bench -- benchmarks/session-cold-read/cold-read.bench.ts
```

## Model Experience

None; the benchmark runs offline against synthetic session logs and registers no model-visible surface.
