# Session cold-read benchmark

English | [中文](README.zh.md)

## Summary

This benchmark opens a deterministic 24,000-event current-generation Zstandard Session log in fresh Node processes. It runs the sliced main-thread path with the worker path disabled and the worker-backed path with `workerReadThresholdBytes: 1`, recording the median longest main-thread run, median total wall time, main-thread CPU time, and peak RSS through the shared benchmark report. The measured conditions are the Host main thread's longest synchronous run (thread CPU for the sliced path, event-loop delay for the worker path), total read wall time, and process peak memory.

## Workload and budgets

The fixture is generated inside each fresh worker process and contains 24,000 events: 12,000 completed turns of `turn/start` and `turn/end`. Each scenario runs five samples in separate plain-Node child processes with explicit GC. Reference expectations are 16 ms for the longest main-thread run in both scenarios, 200 ms main-thread CPU for the worker-backed read, 250 ms total wall for the sliced read, and 500 ms total wall for the worker-backed read; CI applies the shared two-CPU scale and variance headroom. The worker module must be compiled to `benchmarks/.dsh-build/session-cold-read/cold-read.worker.js` and workspace packages must resolve to built `lib` entries before running.

## Running

Run the compiled benchmark with the repository benchmark launcher:

```sh
pnpm run test:bench -- benchmarks/session-cold-read/cold-read.bench.ts
```

## Model Experience

None; the benchmark runs offline against synthetic session logs and registers no model-visible surface.
