# Agent Note：Spawn worker 命令生命周期

Status: implemented

[English](2026-12-16-spawn-worker-command-lifetime.md) | 中文

## Problem

收集输出的 POSIX spawn 通过 `dsh-worker-pool` 的 worker 线程启动子进程。承载子进程的流没有显式的 `timeoutMs`，于是池的 60 秒调用超时作用到了整个命令：运行 60 秒或更久的健康命令会被 `WORKER_POOL_TIMEOUT` 截断，输出停在那一刻，池还会终止该 worker。由该 worker 线程创建的子进程随后保持 `<defunct>`，因为只有创建它的线程能等待它。`bash` 工具默认允许 120 秒、最长 600 秒，所以只要 spawn 走 worker，介于 60 秒与工具超时之间的命令都会受影响。此前没有测试运行超过池超时的命令。

## Decision

**流的超时取最大计时器延迟。** `runWorkerSpawn` 向 `pool.stream` 传入 `timeoutMs: MAX_TIMER_DELAY_MS`。命令的生命周期属于 spawn 规格的 abort 信号、`graceMs` 与调用方的超时（shell 执行器的 `timeoutMs`，受 `maxTimeoutMs` 限制），而不属于池。池对其他调用方仍保持 60 秒默认值。

**停止先结束进程组，再释放流。** 由 Provider 发起的停止（`terminate`、abort、释放、宽限后的 SIGKILL）从主线程向进程组发信号，流在 worker 报告组长 `exit` 后自行结束；worker 自己的事件循环回收组长。子进程已启动后流失败时，命令被拒绝，该拒绝使受管绑定终止整个进程组，因此不会留下存活成员。

**worker 带着存活子进程消失会留下 defunct 组长。** Node 没有回收其他线程子进程的 API，主线程也无法等待它。创建它的 worker 被终止或崩溃时，组长会保持 defunct 直到宿主退出。Provider 只保证进程组中没有存活进程。在 macOS 上，只剩僵尸进程的进程组会被探测为仍存在，因此该命令的 `waitForExit()` 不会 resolve，Provider 的释放会等到关闭期限；在 Linux 上探测读取 `/proc`，把僵尸视为已消失，等待会 resolve。这一点已写入 `subprocess-local` README，并由测试固定。

**`spawnWorkers` 决定 worker 数量。** Provider 配置字段 `spawnWorkers`（默认 2）既是池大小也是租约上限；当所有 worker 都在运行命令时，下一次 spawn 在主线程启动，这样需要释放另一个命令的后台作业不会死锁。

**进程组探测跳过异常堆栈。** `probeGroup` 在单次 `process.kill(-pid, 0)` 调用期间把 `Error.stackTraceLimit` 设为 0，并在任何其他代码运行前恢复。每次扫描空进程组都会抛出的 ESRCH 异常，成本从约 3.2 µs 降到约 0.8 µs。

验证：池超时测试使用 1 秒调用超时的池和 3 秒命令，分别位于 `worker-spawn.spec.ts` 与通过 `bash-local` 的 `worker-spawn-composition.spec.ts`；基于 `ps` 的测试断言流失败后没有存活的进程组成员，以及 Provider 发起的停止之后组长已被回收。挂载 worker 的 `bash-local` 运行 65 秒命令，以 exit 0 结束且输出完整。

## Alternatives considered

**从主线程回收组长。** 否决：子进程是 worker 线程 libuv 循环的子进程，没有 JavaScript API 可以等待其他线程的子进程。

**为流提供可配置的超时上限。** 否决：没有调用方需要“由命令自己决定”以外的值，shell 执行器已经限制了单次调用的超时，再加一层上限会再次悄悄缩短命令。

**调高池的 `defaultTaskTimeoutMs`。** 否决：这会改变所有池使用者，而且流仍然有上限。

**长命令只在主线程运行。** 否决：这会带回 worker spawn 已消除的卡顿。

## Consequences

调用方允许的任意长度的健康命令都经 worker 运行，没有进程组成员能比停止或失败的流活得更久。代价是 worker 线程带着存活子进程消失时会留下 defunct 组长（且在 macOS 上该命令的 `waitForExit()` 不会 resolve），以及 `spawnWorkers` 大于 1 时多一个 worker 线程（空闲 worker 在池的空闲超时后退出）。
