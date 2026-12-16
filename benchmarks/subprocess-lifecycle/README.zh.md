# 子进程生命周期基准

[English](README.md) | 中文

## 概述

本基准在按核数缩放的背景 CPU 负载下运行生产本地子进程 Provider，同时保留九个各含四名成员的托管进程组，并执行 40 次收集输出的 spawn。它通过共享基准报告记录主线程 timer-gap p99、同步退出探测占墙钟时间的比例、spawn 耗时与峰值 RSS。

## 负载与预算

编译后的 worker 挂载 `dsh-worker-pool` 与 `dsh-subprocess-local`，启动 `max(48, availableParallelism() * 12)` 个后台 `yes` 进程，保留九个 leader 退出但四名休眠成员存活的托管组，然后运行 40 次带收集标准输出与错误的 `bash -c true` spawn。参考期望为主线程 timer-gap p99 不超过 25 ms，且退出探测占墙钟时间比例不超过 0.05；CI 对 timer-gap 预算应用共享的双 CPU 缩放，无量纲比例不缩放。扫描器节拍为上次扫描耗时的 19 倍，因此仅探测时间的理论上限为 1/19（5.26%），单样本可能接近或略高于 5%；测试断言三个样本的中位数并记录每个样本。三个样本在独立普通 Node 子进程中运行。运行前必须把 worker 模块编译到 `benchmarks/.dsh-build/subprocess-lifecycle/subprocess-lifecycle.worker.js`，并确保工作区包解析到构建后的 `lib` 入口。

## 运行

使用仓库基准启动器运行已编译基准：

```sh
pnpm run test:bench -- benchmarks/subprocess-lifecycle/subprocess-lifecycle.bench.ts
```

## 模型体验

无；基准离线运行，不注册任何模型可见表面。
