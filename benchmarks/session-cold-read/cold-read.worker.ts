/** Isolated cold-read benchmark worker for sliced and worker-backed log reads. */

import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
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

/** Read path selected by the parent benchmark. */
export type ColdReadBenchmarkPath = 'sliced' | 'worker'

/** Deterministic fixture selected by the parent benchmark. */
export type ColdReadBenchmarkFixture = 'base' | 'size-0.5' | 'size-1' | 'size-2' | 'size-4' | 'compactions'

/** Scenario selected by the parent benchmark. */
export interface ColdReadBenchmarkScenario {
  readonly path: ColdReadBenchmarkPath
  readonly fixture: ColdReadBenchmarkFixture
}

/** Measurements emitted by one isolated cold-read sample. */
export interface ColdReadWorkerReport {
  readonly path: ColdReadBenchmarkPath
  readonly fixture: ColdReadBenchmarkFixture
  readonly events: number
  readonly compressedBytes: number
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
const PAYLOAD_CHARS = 1024
/** Approximate compressed bytes per random-payload user event. */
const COMPRESSED_BYTES_PER_EVENT = 768

function syntheticHeader(): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: brandString<SessionId>(SESSION_ID),
    createdAt: 1_700_000_000_000,
    isSeeded: false,
    cwd: '/benchmark',
  }
}

function baseEvents(): SessionEvent[] {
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

/** Deterministic incompressible payload so compressed targets stay stable across runs. */
function deterministicPayload(state: { value: number }): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let output = ''
  for (let index = 0; index < PAYLOAD_CHARS; index += 1) {
    state.value ^= state.value << 13
    state.value ^= state.value >>> 17
    state.value ^= state.value << 5
    output += alphabet[(state.value >>> 0) % alphabet.length] as string
  }
  return output
}

function userMessageEvent(seq: number, id: string, payload: string): SessionEvent {
  return JSON.parse(JSON.stringify({
    type: 'user/message',
    seq: SessionSeq(seq),
    time: seq,
    surfaceOp: 'append',
    data: {
      id,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: payload }],
    },
  })) as SessionEvent
}

function sizedEvents(targetMiB: number): SessionEvent[] {
  const targetBytes = targetMiB * 1024 * 1024
  const count = Math.max(1, Math.ceil(targetBytes / COMPRESSED_BYTES_PER_EVENT))
  const events: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 1 } },
  ]
  const state = { value: 0x9e3779b9 }
  for (let index = 0; index < count; index += 1) {
    events.push(userMessageEvent(index + 1, `message-${String(index)}`, deterministicPayload(state)))
  }
  events.push({
    type: 'turn/end',
    seq: SessionSeq(events.length),
    time: events.length,
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  return events
}

function compactionEvents(): SessionEvent[] {
  const surface = 1500
  const compactions = 100
  const events: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 1 } },
  ]
  for (let index = 1; index <= surface; index += 1) {
    events.push(userMessageEvent(index, `surface-${String(index)}`, 'surface'))
  }
  let seq = surface + 1
  const span = Array.from({ length: surface }, (_value, index) => index + 1)
  for (let index = 0; index < compactions; index += 1) {
    const compactionId = `compaction-${String(index)}`
    const sourceCommandId = `command-${String(index)}`
    events.push(JSON.parse(JSON.stringify({ type: 'compaction/start', seq: SessionSeq(seq++), time: seq, data: { compactionId, sourceCommandId, turn: 1 } })) as SessionEvent)
    events.push(JSON.parse(JSON.stringify({
      type: 'compaction/summary',
      seq: SessionSeq(seq++),
      time: seq,
      data: {
        compactionId, sourceCommandId, summary: [{ type: 'text', text: 'summary' }],
        shadowedRange: { start: 1, end: surface }, shadowedSeqs: span, shadowedTokenCount: surface,
        provider: 'mock', model: 'mock',
      },
    })) as SessionEvent)
    events.push(JSON.parse(JSON.stringify({ type: 'compaction/end', seq: SessionSeq(seq++), time: seq, data: { compactionId, sourceCommandId, turn: 1 } })) as SessionEvent)
  }
  events.push({
    type: 'turn/end',
    seq: SessionSeq(seq),
    time: seq + 1,
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  return events
}

function fixtureEvents(fixture: ColdReadBenchmarkFixture): SessionEvent[] {
  switch (fixture) {
    case 'base': return baseEvents()
    case 'size-0.5': return sizedEvents(0.5)
    case 'size-1': return sizedEvents(1)
    case 'size-2': return sizedEvents(2)
    case 'size-4': return sizedEvents(4)
    case 'compactions': return compactionEvents()
  }
}

async function compressedSize(root: string): Promise<number> {
  const entries = await readdir(root, { recursive: true })
  const file = entries.find(entry => entry.endsWith('.zstd'))
  if (file === undefined) throw new Error('benchmark fixture has no zstd artifact')
  return (await stat(join(root, file))).size
}

async function writeFixture(root: string, fixture: ColdReadBenchmarkFixture): Promise<{ events: number; compressedBytes: number }> {
  const ctx = new Context()
  try {
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
    const header = syntheticHeader()
    const events = fixtureEvents(fixture)
    const handle = await ctx.sessionPersistence.create(header)
    try {
      for (let start = 0; start < events.length; start += APPEND_BATCH) {
        await handle.append(events.slice(start, start + APPEND_BATCH))
      }
    } finally {
      await handle.close()
    }
    return { events: events.length, compressedBytes: await compressedSize(root) }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function readOnce(root: string, path: ColdReadBenchmarkPath): Promise<number> {
  const ctx = new Context()
  try {
    if (path === 'worker') await ctx.plugin(WorkerPoolService)
    await ctx.plugin(JsonlSessionPersistence, {
      root,
      compression: 'zstd',
      readSliceBudgetMs: 8,
      ...path === 'worker'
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

const [rootArg, pathArg, fixtureArg = 'base'] = process.argv.slice(2)
const fixtures: readonly ColdReadBenchmarkFixture[] = ['base', 'size-0.5', 'size-1', 'size-2', 'size-4', 'compactions']
if (rootArg === undefined || (pathArg !== 'sliced' && pathArg !== 'worker')
  || !fixtures.includes(fixtureArg as ColdReadBenchmarkFixture)) {
  throw new Error('usage: cold-read.worker.js <root> <sliced|worker> [base|size-0.5|size-1|size-2|size-4|compactions]')
}
const path: ColdReadBenchmarkPath = pathArg
const fixture = fixtureArg as ColdReadBenchmarkFixture
const root = await mkdtemp(join(tmpdir(), 'dsh-cold-read-bench-'))
let report: ColdReadWorkerReport
try {
  await mkdir(root, { recursive: true })
  const written = await writeFixture(root, fixture)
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
    events = await readOnce(root, path)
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
    path,
    fixture,
    events,
    compressedBytes: written.compressedBytes,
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
