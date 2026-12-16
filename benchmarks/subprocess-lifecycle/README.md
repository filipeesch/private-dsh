# Subprocess lifecycle benchmark

English | [中文](README.zh.md)

## Summary

This benchmark runs the production local subprocess provider under core-scaled background CPU load with nine surviving four-member managed process groups and 40 collected-output spawns. It records the main-thread timer-gap p99, the share of wall time spent synchronously in exit probes, spawn wall time, and peak RSS through the shared benchmark report.

## Workload and budgets

The compiled worker mounts `dsh-worker-pool` and `dsh-subprocess-local`, starts `max(48, availableParallelism() * 12)` background `yes` processes, keeps nine managed groups whose leader exits while four sleeping members survive, and then runs 40 `bash -c true` spawns with collected standard output and error. Reference expectations are a 25 ms main-thread timer-gap p99 and an exit-probe share of at most 0.05 of wall time; CI applies the shared two-CPU scale to the timer-gap budget and leaves the dimensionless share unscaled. The sweeper cadence is 19 times its measured sweep cost, so probe time alone has a 1/19 (5.26%) theoretical ceiling and individual samples can sit near or slightly above 5%; the test asserts the median of three samples and records every sample. Three samples run in separate plain-Node child processes. The worker module must be compiled to `benchmarks/.dsh-build/subprocess-lifecycle/subprocess-lifecycle.worker.js` and workspace packages must resolve to built `lib` entries before running.

## Running

Run the compiled benchmark with the repository benchmark launcher:

```sh
pnpm run test:bench -- benchmarks/subprocess-lifecycle/subprocess-lifecycle.bench.ts
```

## Model Experience

None; the benchmark runs offline and registers no model-visible surface.
