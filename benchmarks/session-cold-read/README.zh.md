# Session 冷读取基准

[English](README.md) | 中文

## 概述

本基准在全新的 Node 进程中打开确定性的 24,000 事件当前代际 Zstandard Session 日志。它运行关闭 worker 路径的切片主线程路径，以及设置 `workerReadThresholdBytes: 1` 的 worker 路径，通过共享基准报告记录最长主线程运行中位数、总耗时中位数、主线程 CPU 时间与峰值 RSS。测量条件为主线程最长同步运行（切片路径使用线程 CPU，worker 路径使用事件循环延迟）、总读取耗时与进程峰值内存。

## 负载与预算

夹具在每个全新 worker 进程中生成，包含 24,000 个事件：12,000 个由 `turn/start` 与 `turn/end` 构成的已完成轮次。每个场景在独立普通 Node 子进程中运行五个样本并显式触发 GC。参考机器期望为两种场景最长主线程运行 16 ms、worker 读取主线程 CPU 200 ms、切片读取总耗时 250 ms、worker 读取总耗时 500 ms；CI 应用共享的双 CPU 缩放与波动余量。运行前必须把 worker 模块编译到 `benchmarks/.dsh-build/session-cold-read/cold-read.worker.js`，并确保工作区包解析到构建后的 `lib` 入口。

## 运行

使用仓库基准启动器运行已编译基准：

```sh
pnpm run test:bench -- benchmarks/session-cold-read/cold-read.bench.ts
```

## 模型体验

无；基准离线运行在合成会话日志之上，不注册任何模型可见表面。
