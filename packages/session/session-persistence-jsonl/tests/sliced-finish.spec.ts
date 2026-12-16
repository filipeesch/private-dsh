import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import WorkerPoolService from '@deepseek-ai/dsh-worker-pool'
import { Context } from '@deepseek-ai/cordis'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionLogScanner } from '../src/format.ts'
import { toHeaderLine } from '../src/format.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'

function rawLog(id: string, events: readonly unknown[]): string {
  const header = JSON.stringify(toHeaderLine(meta(id, '/work')))
  return [header, ...events.map(event => JSON.stringify(event))].join('\n') + '\n'
}

function splitRaw(raw: string): { header: Buffer; rest: Buffer } {
  const end = raw.indexOf('\n')
  return {
    header: Buffer.from(raw.slice(0, end + 1)),
    rest: Buffer.from(raw.slice(end + 1)),
  }
}

async function runScan(raw: string, sliced: boolean, budgetMs = 0.001): Promise<{ result?: unknown; error?: string }> {
  const { header, rest } = splitRaw(raw)
  try {
    const scanner = new SessionLogScanner(header)
    scanner.write(rest)
    const result = sliced ? await scanner.finishSliced(budgetMs) : scanner.finish()
    return { result }
  } catch (error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

function userEvent(seq: number, id: string): unknown {
  return {
    type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
    data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'input' }] },
  }
}

function compactionLog(compactions: number, surface: number): unknown[] {
  const events: unknown[] = [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }]
  for (let index = 1; index <= surface; index += 1) events.push(userEvent(index, `message-${index}`))
  let seq = surface + 1
  const span = Array.from({ length: surface }, (_, index) => index + 1)
  for (let index = 0; index < compactions; index += 1) {
    const compactionId = `compaction-${index}`
    const sourceCommandId = `command-${index}`
    events.push({ type: 'compaction/start', seq: seq++, time: seq, data: { compactionId, sourceCommandId, turn: 1 } })
    events.push({
      type: 'compaction/summary', seq: seq++, time: seq, data: {
        compactionId, sourceCommandId, summary: [{ type: 'text', text: 'summary' }],
        shadowedRange: { start: 1, end: surface }, shadowedSeqs: span, shadowedTokenCount: surface,
        provider: 'mock', model: 'mock',
      },
    })
    events.push({ type: 'compaction/end', seq: seq++, time: seq, data: { compactionId, sourceCommandId, turn: 1 } })
  }
  events.push({ type: 'turn/end', seq, time: seq + 1, data: { turn: 1, reason: { kind: 'completed' } } })
  return events
}

interface OccupationReport {
  readonly maxSyncCpuMs: number
}

function runOccupationProbe(root: string, id: string, mode: 'sliced' | 'worker'): Promise<OccupationReport> {
  const fixture = join(import.meta.dirname, 'fixtures', 'cold-read-occupation.ts')
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--import', import.meta.resolve('tsx/esm'), fixture, root, id, mode,
    ], {
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: join(import.meta.dirname, '..', '..', '..', '..', 'tsconfig.base.json'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code !== 0) { reject(new Error(`occupation probe failed with code ${String(code)}: ${stderr}`)); return }
      try {
        resolve(JSON.parse(stdout.trim().split('\n').findLast(line => line.startsWith('{')) ?? '') as OccupationReport)
      } catch (error: unknown) {
        reject(new Error(`occupation probe returned invalid output: ${stdout}`, { cause: error }))
      }
    })
  })
}

describe('sliced scanner finish equals unsliced finish', () => {
  it('matches on a valid log', async () => {
    const raw = rawLog('finish-valid', oneTurnLog())
    const sync = await runScan(raw, false)
    const sliced = await runScan(raw, true)
    expect(sync.error).toBeUndefined()
    expect(sliced).toEqual(sync)
  })

  it('matches on a torn tail', async () => {
    const raw = rawLog('finish-torn', oneTurnLog()) + '{"type":"turn/start","seq":6'
    const sync = await runScan(raw, false)
    const sliced = await runScan(raw, true)
    expect(sync.error).toBeUndefined()
    expect(sliced).toEqual(sync)
  })

  it('matches on a corrupt committed record', async () => {
    const raw = `${JSON.stringify(toHeaderLine(meta('finish-corrupt', '/work')))}\nnot json\n${JSON.stringify({ type: 'turn/end', seq: 0, time: 1, data: { turn: 1, reason: { kind: 'completed' } } })}\n`
    const sync = await runScan(raw, false)
    const sliced = await runScan(raw, true)
    expect(sync.error).toBeDefined()
    expect(sliced.error).toBe(sync.error)
  })

  it('matches on an invalid relationship', async () => {
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      userEvent(1, 'input-1'),
      { type: 'compaction/prune', seq: 2, time: 3, data: { shadowedRange: { start: 1, end: 1 }, shadowedSeqs: [0], shadowedTokenCount: 1 } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const raw = rawLog('finish-invalid-relationship', events)
    const sync = await runScan(raw, false)
    const sliced = await runScan(raw, true)
    expect(sync.error).toContain('shadowedSeqs do not name an exact current surface span')
    expect(sliced.error).toBe(sync.error)
  })

  it('matches on an unknown required event type', async () => {
    const events = [...oneTurnLog(), { type: 'future/unknown', seq: SessionSeq(6), time: 7, data: {} }]
    const raw = rawLog('finish-unknown', events)
    const sync = await runScan(raw, false)
    const sliced = await runScan(raw, true)
    expect(sync.error).toBeUndefined()
    expect(sliced).toEqual(sync)
  })

  it('rejects with the abort reason between slices and returns no events', async () => {
    const raw = rawLog('finish-abort', compactionLog(100, 1500))
    const { header, rest } = splitRaw(raw)
    const scanner = new SessionLogScanner(header)
    scanner.write(rest)
    const controller = new AbortController()
    const reason = new Error('abort between validation slices')
    const pending = scanner.finishSliced(0.001, controller.signal)
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
  })

  it('slices a 100-compaction log and matches the unsliced result on both read paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-compaction-'))
    const header = meta('finish-compactions', '/work')
    const events = compactionLog(100, 1500)
    const raw = rawLog(header.id, events)
    const sync = await runScan(raw, false)
    const sliced = await runScan(raw, true)
    expect(sync.error).toBeUndefined()
    expect(sliced).toEqual(sync)
    expect((sync.result as { events: unknown[] }).events).toHaveLength(events.length)

    const ctx = new Context()
    const workerCtx = new Context()
    try {
      await ctx.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1_000_000_000 })
      const handle = await ctx.sessionPersistence.create(header)
      try {
        await handle.append(events as SessionEvent[])
      } finally {
        await handle.close()
      }
      await workerCtx.plugin(WorkerPoolService)
      await workerCtx.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1, workerBatchEvents: 50 })
      const mainRead = await ctx.sessionPersistence.open(header.id, 'read')
      let mainEvents: readonly SessionEvent[]
      try {
        mainEvents = (await mainRead.read()).events
      } finally {
        await mainRead.close()
      }
      const workerRead = await workerCtx.sessionPersistence.open(header.id, 'read')
      try {
        const workerEvents = (await workerRead.read()).events
        expect(workerEvents).toEqual(mainEvents)
        expect(workerEvents).toHaveLength(events.length)
      } finally {
        await workerRead.close()
      }
      const slicedReport = await runOccupationProbe(root, header.id, 'sliced')
      const workerReport = await runOccupationProbe(root, header.id, 'worker')
      // Reference-machine expectation is 16 ms longest synchronous run. Shared CI applies
      // the repository 2x time scale plus 25% variance headroom, giving 40 ms.
      const referenceBudgetMs = 16
      const budget = Math.ceil(referenceBudgetMs * 2 * 1.25)
      expect(referenceBudgetMs).toBe(16)
      expect(slicedReport.maxSyncCpuMs).toBeLessThanOrEqual(budget)
      expect(workerReport.maxSyncCpuMs).toBeLessThanOrEqual(budget)
    } finally {
      await workerCtx.fiber.dispose()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)
})
