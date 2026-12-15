/** Isolated cold-read benchmark worker for sliced and worker-backed log reads. */

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SESSION_FORMAT_VERSION, SessionSeq, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import WorkerPoolService from '@deepseek-ai/dsh-worker-pool'
import { assertBuiltBenchmarkRuntime } from '../support/built-worker.ts'

/** Scenario selected by the parent benchmark. */
export type ColdReadBenchmarkScenario = 'sliced' | 'worker'

/** Measurements emitted by one isolated cold-read sample. */
export interface ColdReadWorkerReport {
  readonly scenario: ColdReadBenchmarkScenario
  readonly events: number
  readonly totalWallMs: number
  readonly mainThreadCpuMs: number
  readonly maxSyncCpuMs: number
  readonly maxTimerGapMs: number
  readonly maxEventLoopDelayMs: number
  readonly peakRssMb: number
}

const EVENT_COUNT = 24_000
const APPEND_BATCH = 250
const SESSION_ID = 'benchmark-cold-read'

function syntheticHeader(): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: brandString<SessionId>(SESSION_ID),
    createdAt: 1_700_000_000_000,
    isSeeded: false,
    cwd: '/benchmark',
  }
}

function syntheticEvents(): SessionEvent[] {
  const events: SessionEvent[] = []
  let turn = 1
  while (events.length < EVENT_COUNT) {
    events.push({ type: 'turn/start', seq: SessionSeq(events.length), time: events.length, data: { turn } })
    if (events.length >= EVENT_COUNT) break
    events.push({ type: 'turn/end', seq: SessionSeq(events.length), time: events.length, data: { turn, reason: { kind: 'completed' } } })
    turn += 1
  }
  return events
}

async function writeFixture(root: string): Promise<void> {
  const ctx = new Context()
  try {
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
    const header = syntheticHeader()
    const events = syntheticEvents()
    const handle = await ctx.sessionPersistence.create(header)
    try {
      for (let start = 0; start < events.length; start += APPEND_BATCH) {
        await handle.append(events.slice(start, start + APPEND_BATCH))
      }
    } finally {
      await handle.close()
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function readOnce(root: string, scenario: ColdReadBenchmarkScenario): Promise<number> {
  const ctx = new Context()
  try {
    if (scenario === 'worker') await ctx.plugin(WorkerPoolService)
    await ctx.plugin(JsonlSessionPersistence, {
      root,
      compression: 'zstd',
      readSliceBudgetMs: 8,
      ...scenario === 'worker'
        ? { workerReadThresholdBytes: 1, workerBatchEvents: 500 }
        : { workerReadThresholdBytes: 1_000_000_000 },
    })
    const handle = await ctx.sessionPersistence.open(brandString<SessionId>(SESSION_ID), 'read')
    try {
      const read = await handle.read()
      return read.events.length
    } finally {
      await handle.close()
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

assertBuiltBenchmarkRuntime(import.meta.url, {
  '@deepseek-ai/dsh-session-persistence-jsonl': import.meta.resolve('@deepseek-ai/dsh-session-persistence-jsonl'),
  '@deepseek-ai/dsh-worker-pool': import.meta.resolve('@deepseek-ai/dsh-worker-pool'),
})

const [rootArg, scenarioArg] = process.argv.slice(2)
if (rootArg === undefined || (scenarioArg !== 'sliced' && scenarioArg !== 'worker')) {
  throw new Error('usage: cold-read.worker.js <root> <sliced|worker>')
}
const scenario: ColdReadBenchmarkScenario = scenarioArg
const root = await mkdtemp(join(tmpdir(), 'dsh-cold-read-bench-'))
let report: ColdReadWorkerReport
try {
  await mkdir(root, { recursive: true })
  await writeFixture(root)
  const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc
  gc?.()

  const originalYield = scheduler.yield
  let cpuMark = process.threadCpuUsage()
  let maxSyncCpuMs = 0
  const recordSegment = (): void => {
    const cpu = process.threadCpuUsage(cpuMark)
    const ms = (cpu.user + cpu.system) / 1000
    if (ms > maxSyncCpuMs) maxSyncCpuMs = ms
    cpuMark = process.threadCpuUsage()
  }
  const patched = scheduler as typeof scheduler & { yield: () => Promise<void> }
  patched.yield = async (): Promise<void> => {
    recordSegment()
    await originalYield.call(scheduler)
    cpuMark = process.threadCpuUsage()
  }

  const histogram = monitorEventLoopDelay({ resolution: 1 })
  histogram.enable()
  let last = performance.now()
  let maxTimerGapMs = 0
  const interval = setInterval(() => {
    const now = performance.now()
    const gap = now - last
    if (gap > maxTimerGapMs) maxTimerGapMs = gap
    last = now
  }, 1)
  const cpuStart = process.threadCpuUsage()
  const started = performance.now()
  let events = 0
  try {
    events = await readOnce(root, scenario)
    recordSegment()
  } finally {
    clearInterval(interval)
    histogram.disable()
    patched.yield = originalYield
  }
  const totalWallMs = performance.now() - started
  const cpu = process.threadCpuUsage(cpuStart)
  const mainThreadCpuMs = (cpu.user + cpu.system) / 1000
  report = {
    scenario,
    events,
    totalWallMs,
    mainThreadCpuMs,
    maxSyncCpuMs,
    maxTimerGapMs,
    maxEventLoopDelayMs: histogram.max / 1e6,
    peakRssMb: Math.round(process.resourceUsage().maxRSS / 102.4) / 10,
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
process.stdout.write(JSON.stringify(report) + '\n')
