/** Isolated subprocess-lifecycle benchmark worker: surviving groups, contention, and spawn timer gaps. */

import { spawn, type ChildProcess } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { performance } from 'node:perf_hooks'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { SpawnWorkerStream } from '@deepseek-ai/dsh-subprocess-local/src/spawn.ts'
import WorkerPoolService from '@deepseek-ai/dsh-worker-pool'
import { assertBuiltBenchmarkRuntime } from '../support/built-worker.ts'

/** Measurements emitted by one isolated subprocess-lifecycle sample. */
export interface SubprocessLifecycleReport {
  readonly loadProcesses: number
  readonly survivingGroups: number
  readonly spawns: number
  readonly timerGapP99Ms: number
  readonly timerGapMaxMs: number
  readonly exitProbeMs: number
  readonly exitProbeShare: number
  readonly spawnWallMs: number
  readonly peakRssMb: number
  /** Long-running commands holding a worker while the spawns run. */
  readonly longCommands: number
  /** Configured `spawnWorkers`; undefined uses the provider default. */
  readonly spawnWorkers: number | undefined
  /** Spawns that reached the spawn worker pool; the rest started on the main thread. */
  readonly workerSpawns: number
}

assertBuiltBenchmarkRuntime(import.meta.url, {
  '@deepseek-ai/dsh-subprocess-local': import.meta.resolve('@deepseek-ai/dsh-subprocess-local'),
  '@deepseek-ai/dsh-worker-pool': import.meta.resolve('@deepseek-ai/dsh-worker-pool'),
})

/** Mirrors the provider's `spawnWorkers` default so the observed pool matches it. */
const DEFAULT_BENCH_SPAWN_WORKERS = 2
const GROUP_COUNT = 9
const GROUP_MEMBERS = 4
const SPAWN_COUNT = 40
const cwd = process.cwd()
/** Optional second argument: number of long commands started before the measured spawns. */
const longCommands = Number(process.argv[3] ?? 0)
/** Optional third argument: `spawnWorkers` for the provider; omitted keeps the provider default. */
const spawnWorkers = process.argv[4] === undefined ? undefined : Number(process.argv[4])
const loadProcesses = Math.max(48, availableParallelism() * 12)
const busy: ChildProcess[] = []
const ctx = new Context()
let report: SubprocessLifecycleReport | undefined
try {
  for (let index = 0; index < loadProcesses; index += 1) {
    const child = spawn('yes', [], { stdio: 'ignore' })
    child.on('error', () => {})
    busy.push(child)
  }
  await ctx.plugin(WorkerPoolService)
  await ctx.plugin(LocalSubprocessRuntime, spawnWorkers === undefined ? {} : { spawnWorkers })
  const collect = { maxBytes: 64_000 }
  let workerSpawns = 0
  const realPool = ctx.workerPool.pool({
    name: 'bench-spawn-pool',
    entry: new URL(import.meta.resolve('@deepseek-ai/dsh-subprocess-local').replace(/index\.js$/, 'spawn-worker.js')),
    size: spawnWorkers ?? DEFAULT_BENCH_SPAWN_WORKERS,
  })
  ;(ctx.subprocess as InstanceType<typeof LocalSubprocessRuntime>).internals = {
    workerPool: {
      stream<Item>(handler: string, input: unknown, options?: Parameters<SpawnWorkerStream['stream']>[2]) {
        workerSpawns += 1
        return realPool.stream<Item>(handler, input, options)
      },
      dispose: async () => { await realPool.dispose() },
    },
  }
  const longHandles = Array.from({ length: longCommands }, () => ctx.subprocess.spawn({
    argv: ['bash', '-c', 'sleep 120'],
    cwd,
    stdio: { stdin: 'ignore', stdout: collect, stderr: collect },
    graceMs: 200,
  }))
  let survivingCount = 0
  for (let index = 0; index < GROUP_COUNT; index += 1) {
    const members = Array.from({ length: GROUP_MEMBERS }, () => 'sleep 120 >/dev/null 2>&1 &').join(' ')
    const handle = ctx.subprocess.spawn({
      argv: ['bash', '-c', `${members} exit 0`],
      cwd,
      stdio: { stdin: 'ignore', stdout: collect, stderr: collect },
      graceMs: 200,
    })
    await handle.done
    survivingCount += 1
  }
  await new Promise(resolve => setTimeout(resolve, 250))
  const workerSpawnsBeforeMeasurement = workerSpawns

  let probeMs = 0
  const originalKill = process.kill
  process.kill = ((pid: number, signal?: NodeJS.Signals | number): boolean => {
    if (signal !== 0) return originalKill.call(process, pid, signal)
    const start = performance.now()
    try {
      return originalKill.call(process, pid, signal)
    } finally {
      probeMs += performance.now() - start
    }
  }) as typeof process.kill
  const gaps: number[] = []
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    gaps.push(now - last)
    last = now
  }, 1)
  const started = performance.now()
  try {
    for (let index = 0; index < SPAWN_COUNT; index += 1) {
      const handle = ctx.subprocess.spawn({
        argv: ['bash', '-c', 'true'],
        cwd,
        stdio: { stdin: 'ignore', stdout: collect, stderr: collect },
        graceMs: 200,
      })
      await handle.done
    }
  } finally {
    const wallMs = performance.now() - started
    clearInterval(timer)
    process.kill = originalKill
    const sorted = [...gaps].sort((left, right) => left - right)
    const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] ?? 0
    report = {
      loadProcesses,
      survivingGroups: survivingCount,
      spawns: SPAWN_COUNT,
      timerGapP99Ms: p99,
      timerGapMaxMs: sorted.at(-1) ?? 0,
      exitProbeMs: probeMs,
      exitProbeShare: wallMs > 0 ? probeMs / wallMs : 0,
      spawnWallMs: wallMs,
      peakRssMb: Math.round(process.resourceUsage().maxRSS / 102.4) / 10,
      longCommands,
      spawnWorkers,
      workerSpawns: workerSpawns - workerSpawnsBeforeMeasurement,
    }
    for (const handle of longHandles) handle.terminate()
  }
  await ctx.fiber.dispose()
} finally {
  for (const child of busy) {
    try { child.kill('SIGKILL') } catch (_error) { /* Load process already exited. */ }
  }
  await ctx.fiber.dispose().catch(() => {})
}
process.stdout.write(JSON.stringify(report) + '\n')
