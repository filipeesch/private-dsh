/** Plain-main-thread occupation probe for a stored log read without the worker path. */
import { performance } from 'node:perf_hooks'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import WorkerPoolService from '@deepseek-ai/dsh-worker-pool'

const [root, id, mode] = process.argv.slice(2)
if (root === undefined || id === undefined) throw new Error('usage: cold-read-occupation.ts <root> <sessionId> [worker]')
const ctx = new Context()
if (mode === 'worker') await ctx.plugin(WorkerPoolService)
await ctx.plugin(JsonlSessionPersistence, mode === 'worker'
  ? { root, readSliceBudgetMs: 8, workerReadThresholdBytes: 1, workerBatchEvents: 50 }
  : { root, readSliceBudgetMs: 8, workerReadThresholdBytes: 1_000_000_000 })

// Measure the longest synchronous main-thread CPU segment between yields in
// addition to timer drift, so host CPU contention does not masquerade as a
// synchronous read slice.
const originalYield = scheduler.yield.bind(scheduler)
let cpuMark = process.threadCpuUsage()
let maxSyncCpuMs = 0
const recordSegment = (): void => {
  const cpu = process.threadCpuUsage(cpuMark)
  const ms = (cpu.user + cpu.system) / 1000
  maxSyncCpuMs = Math.max(maxSyncCpuMs, ms)
  cpuMark = process.threadCpuUsage()
}
const patched: { yield: () => Promise<void> } = scheduler
patched.yield = async (): Promise<void> => {
  recordSegment()
  await originalYield()
  cpuMark = process.threadCpuUsage()
}

const histogram = monitorEventLoopDelay({ resolution: 1 })
histogram.enable()
let last = performance.now()
const started = performance.now()
let maxGap = 0
const interval = setInterval(() => {
  const now = performance.now()
  const gap = now - last
  maxGap = Math.max(maxGap, gap)
  last = now
}, 1)
let openMs = 0
let readMs = 0
cpuMark = process.threadCpuUsage()
try {
  const handle = await ctx.sessionPersistence.open(brandString<SessionId>(id), 'read')
  openMs = performance.now() - started
  try {
    await handle.read()
    readMs = performance.now() - started
    recordSegment()
  } finally {
    await handle.close()
  }
} finally {
  clearInterval(interval)
  histogram.disable()
  await ctx.fiber.dispose()
}
process.stdout.write(JSON.stringify({
  maxSyncCpuMs,
  maxGapMs: maxGap,
  eventLoopDelayMaxMs: histogram.max / 1e6,
  readWallMs: performance.now() - started,
  openMs,
  readMs,
}) + '\n')
