# Agent Note: Spawn worker command lifetime

Status: implemented

English | [中文](2026-12-16-spawn-worker-command-lifetime.zh.md)

## Problem

Collected-output POSIX spawns start their child from a worker thread of `dsh-worker-pool`. The stream that carried the child had no explicit `timeoutMs`, so the pool's 60 s call timeout applied to the whole command: a healthy command that ran 60 s or longer was cut with `WORKER_POOL_TIMEOUT`, its output stopped at that point, and the pool terminated the worker. The child, created by that worker thread, then stayed `<defunct>` because only the thread that created a child can wait for it. The `bash` tool allows 120 s by default and 600 s at most, so every command between 60 s and the tool timeout was affected whenever the spawn used the worker. No test ran a command longer than the pool timeout.

## Decision

**The stream's timeout is the largest timer delay.** `runWorkerSpawn` passes `timeoutMs: MAX_TIMER_DELAY_MS` to `pool.stream`. The command's lifetime belongs to the spawn spec's abort signal, `graceMs`, and the caller's timeout (the shell executor's `timeoutMs`, capped by `maxTimeoutMs`), not to the pool. The pool keeps its 60 s default for every other caller.

**Stops end the group before the stream is released.** A provider-initiated stop (`terminate`, abort, disposal, grace SIGKILL) signals the process group from the main thread and the stream ends by itself after the worker reports the leader's `exit`; the worker's own event loop reaps the leader. A stream that fails after the child started rejects the command, and that rejection makes the managed binding terminate the whole group, so no live member survives.

**A worker that dies with a live child leaves a defunct leader.** Node has no API to reap another thread's child, and the main thread cannot wait for it. A leader whose creating worker was terminated or crashed stays defunct until the host exits. The provider guarantees only that no live process of the group remains. On macOS the group probe reports a group whose only member is a zombie as present, so `waitForExit()` for that command does not resolve and provider disposal waits for the shutdown deadline; on Linux the probe reads `/proc`, treats the zombie as gone, and the wait resolves. This is documented in the `subprocess-local` README and pinned by a test.

**`spawnWorkers` sets the worker count.** The provider config field `spawnWorkers` (default 2) is both the pool size and the lease limit; when every worker holds a running command the next spawn starts on the main thread, which keeps a background job that must release another command from deadlocking.

**The group probe skips the exception stack.** `probeGroup` lowers `Error.stackTraceLimit` to 0 for the single `process.kill(-pid, 0)` call and restores it before any other code runs. The ESRCH exception that every sweep of an absent group raises then costs about 0.8 µs instead of about 3.2 µs.

Verification: the pool-timeout tests use a pool with a 1 s call timeout and a 3 s command, in `worker-spawn.spec.ts` and through `bash-local` in `worker-spawn-composition.spec.ts`; a `ps`-based test asserts no live group member after a stream failure and a reaped leader after a provider-initiated stop. A 65 s command through `bash-local` with the worker mounted ends with exit 0 and the complete output.

## Alternatives considered

**Reap the leader from the main thread.** Rejected: the child is a child of the worker thread's libuv loop, and no JavaScript API waits for another thread's child.

**A configurable timeout ceiling on the stream.** Rejected: no caller needs a value other than "the command decides", the shell executor already caps per-call timeouts, and a second ceiling would silently shorten commands again.

**Raise `defaultTaskTimeoutMs` on the pool.** Rejected: it changes every pool user and the stream would still be bounded.

**Run long commands on the main thread only.** Rejected: it brings back the stalls the worker spawn removed.

## Consequences

Healthy commands of any length that the caller allows run through the worker, and no group member outlives a stop or a failed stream. The cost is a residual defunct leader when a worker thread disappears with a live child (with an unresolved `waitForExit()` for that command on macOS), plus one more worker thread (idle workers exit after the pool's idle timeout) when `spawnWorkers` is above 1.
