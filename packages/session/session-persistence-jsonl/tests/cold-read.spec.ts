import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionSeq, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { freezeMessage, type MessageId } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import {
  logPath, sessionDir, toHeaderLine,
} from '../src/format.ts'
import { compressZstdFrame, decompressZstdPrefix, scanZstdFrames } from '../src/zstd.ts'
import { decodeStoredLog, type ReadWorkerItem } from '../src/read-worker.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import WorkerPoolService, { WorkerPoolError } from '@deepseek-ai/dsh-worker-pool'

const roots: string[] = []
const contexts: Context[] = []

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-slice-'))
  roots.push(root)
  return root
}

async function mount(root: string, config: Partial<JsonlSessionPersistence.Config> = {}): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root, ...config })
  return ctx
}

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** Build a valid contiguous log of at least `count` events from tiny completed turns. */
async function writeLargeLog(
  ctx: Context,
  id: string,
  count: number,
  batchSize = 500,
): Promise<SessionHeader> {
  const header = meta(id, '/work')
  const events: SessionEvent[] = oneTurnLog()
  let turn = 2
  while (events.length < count) {
    events.push({ type: 'turn/start', seq: SessionSeq(events.length), time: turn, data: { turn } })
    if (events.length >= count) break
    events.push({ type: 'turn/end', seq: SessionSeq(events.length), time: turn, data: { turn, reason: { kind: 'completed' } } })
    turn += 1
  }
  const handle = await ctx.sessionPersistence.create(header)
  try {
    for (let start = 0; start < events.length; start += batchSize) {
      await handle.append(events.slice(start, start + batchSize))
    }
  } finally {
    await handle.close()
  }
  return header
}

interface StoredLogRead {
  readonly events: readonly SessionEvent[]
  readonly tornTruncateTo: number | undefined
  readonly recoveredTail: readonly SessionEvent[]
}

interface StoredLogReader {
  readStoredLog(path: string, expectedId: SessionId, signal?: AbortSignal): Promise<StoredLogRead>
}

async function readStoredLog(
  ctx: Context,
  path: string,
  id: SessionId,
  signal?: AbortSignal,
): Promise<StoredLogRead> {
  return (ctx.sessionPersistence as typeof ctx.sessionPersistence & StoredLogReader).readStoredLog(path, id, signal)
}

async function readLog(ctx: Context, id: SessionId, path?: string): Promise<StoredLogRead> {
  if (path !== undefined) {
    return readStoredLog(ctx, path, id)
  }
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
    const read = await handle.read()
    return { events: read.events, tornTruncateTo: undefined, recoveredTail: [] }
  } finally {
    await handle.close()
  }
}

/** Truncate one compressed frame so a scan reports it torn. */
async function tornFrame(plaintext: string): Promise<Buffer> {
  const frame = await compressZstdFrame(plaintext)
  const candidateEnds = [
    frame.length - 1,
    frame.length - 4,
    ...[0.9, 0.75, 0.6, 0.5, 0.4, 0.25].map(ratio => Math.floor(frame.length * ratio)),
  ]
  for (const end of candidateEnds) {
    const candidate = frame.subarray(0, end)
    // Keep the torn frame close to complete so its decompressed prefix is non-empty.
    if (scanZstdFrames(candidate).tornStart !== 0) continue
    const decoded = await decompressZstdPrefix(candidate).catch((_decodeFailure: unknown) => Buffer.alloc(0))
    if (decoded.length > 0) return candidate
  }
  throw new Error('could not build torn frame')
}

type FakeWorkerStream = (
  handler: string,
  input: { readonly path: string },
  options?: { readonly signal?: AbortSignal },
) => AsyncIterable<readonly ReadWorkerItem[]>

/** Mount persistence over one scripted worker stream, bypassing real worker threads. */
async function mountFakeWorker(
  root: string,
  stream: FakeWorkerStream,
  config: Partial<JsonlSessionPersistence.Config> = {},
): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('workerPool', {
    pool: () => ({
      name: 'fake',
      size: 1,
      stats: { workers: 0, busy: 0, queued: 0, running: 0 },
      run: () => Promise.reject(new Error('unused')),
      dispose: () => Promise.resolve(),
      stream,
    }),
  } as never)
  await ctx.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1, ...config })
  return ctx
}

function headerItem(header: SessionHeader): ReadWorkerItem {
  return {
    kind: 'header',
    bytes: new TextEncoder().encode(`${JSON.stringify(toHeaderLine(header))}\n`),
  }
}

describe('cold-read slice configuration', () => {
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('rejects readSliceBudgetMs=%s naming the field', async (value) => {
    const root = await freshRoot()
    const ctx = new Context()
    contexts.push(ctx)
    await expect(ctx.plugin(JsonlSessionPersistence, { root, readSliceBudgetMs: value }))
      .rejects.toThrow(/readSliceBudgetMs/)
  })


  it('routes 0.8 MiB and 1.2 MiB logs by the default 1 MiB threshold with identical events', async () => {
    const root = await freshRoot()
    const small = await writeSizedLog(root, 'threshold-0-8', 1_100)
    const large = await writeSizedLog(root, 'threshold-1-2', 1_700)
    const smallBytes = (await stat(logPath(root, small.cwd, small.id, 'zstd'))).size
    const largeBytes = (await stat(logPath(root, large.cwd, large.id, 'zstd'))).size
    expect(smallBytes).toBeGreaterThanOrEqual(838_861)
    expect(smallBytes).toBeLessThan(1_048_576)
    expect(largeBytes).toBeGreaterThanOrEqual(1_258_292)

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(WorkerPoolService)
    const poolSpy = vi.spyOn(ctx.workerPool, 'pool')
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
    const smallRead = await readLog(ctx, small.id)
    expect(smallRead.events).toHaveLength(1_102)
    expect(poolSpy).not.toHaveBeenCalled()
    const largeRead = await readLog(ctx, large.id)
    expect(largeRead.events).toHaveLength(1_702)
    expect(poolSpy).toHaveBeenCalledTimes(1)

    const sliced = await mount(root, { compression: 'zstd', workerReadThresholdBytes: 1_000_000_000 })
    expect((await readLog(sliced, large.id)).events).toEqual(largeRead.events)
    expect((await readLog(sliced, small.id)).events).toEqual(smallRead.events)
  }, 60_000)

  it('defaults the slice budget to 8 ms and the worker threshold to 1 MiB', async () => {
    const root = await freshRoot()
    expect(JsonlSessionPersistence.Config({ root }).readSliceBudgetMs).toBe(8)
    expect(JsonlSessionPersistence.Config({ root }).workerReadThresholdBytes).toBe(1_048_576)
  })
})


/** Write a deterministic incompressible zstd log with {@link eventCount} user messages. */
async function writeSizedLog(root: string, id: string, eventCount: number): Promise<SessionHeader> {
  const header = meta(id, '/work')
  await mkdir(sessionDir(root, header.cwd, header.id), { recursive: true })
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const state = { value: 0x9e3779b9 }
  const payload = (): string => {
    let output = ''
    for (let index = 0; index < 1024; index += 1) {
      state.value ^= state.value << 13
      state.value ^= state.value >>> 17
      state.value ^= state.value << 5
      output += alphabet[(state.value >>> 0) % alphabet.length] as string
    }
    return output
  }
  const events: SessionEvent[] = [{ type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 1 } }]
  for (let index = 0; index < eventCount; index += 1) {
    events.push({
      type: 'user/message',
      seq: SessionSeq(events.length),
      time: events.length,
      surfaceOp: 'append',
      data: freezeMessage({
        id: brandString<MessageId>(`${id}-${String(index)}`),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: payload() }],
      }),
    })
  }
  events.push({
    type: 'turn/end',
    seq: SessionSeq(events.length),
    time: events.length,
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  const frames = [await compressZstdFrame(`${JSON.stringify(toHeaderLine(header))}\n`)]
  for (let start = 0; start < events.length; start += 250) {
    frames.push(await compressZstdFrame(`${events.slice(start, start + 250).map(event => JSON.stringify(event)).join('\n')}\n`))
  }
  await writeFile(logPath(root, header.cwd, header.id, 'zstd'), Buffer.concat(frames))
  return header
}

describe('sliced cold reads equal unsliced reads', () => {
  it('matches on an ordinary log regardless of slice budget', async () => {
    const root = await freshRoot()
    const header = meta('slice-equal', '/work')
    const ctx = await mount(root)
    const handle = await ctx.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const fast = await mount(root, { readSliceBudgetMs: 0.001 })
    const slow = await mount(root, { readSliceBudgetMs: 60_000 })
    expect(await readLog(fast, header.id)).toEqual(await readLog(slow, header.id))
  })

  it('matches on an unknown required event type', async () => {
    const root = await freshRoot()
    const header = meta('slice-unknown', '/work')
    const directory = sessionDir(root, header.cwd, header.id)
    await mkdir(directory, { recursive: true })
    const unknown = { type: 'future/unknown', seq: SessionSeq(6), time: 7, data: {} }
    const document = [
      ...oneTurnLog().map(event => JSON.stringify(event)),
      JSON.stringify(unknown),
      '',
    ].join('\n')
    const frames = [
      await compressZstdFrame(`${JSON.stringify(toHeaderLine(header))}\n`),
      await compressZstdFrame(document),
    ]
    await writeFile(logPath(root, header.cwd, header.id, 'zstd'), Buffer.concat(frames))
    const fast = await mount(root, { readSliceBudgetMs: 0.001 })
    const slow = await mount(root, { readSliceBudgetMs: 60_000 })
    const fastError = await readLog(fast, header.id).catch((error: unknown) => error)
    const slowError = await readLog(slow, header.id).catch((error: unknown) => error)
    expect(fastError).toBeInstanceOf(Error)
    expect((fastError as Error).message).toBe((slowError as Error).message)
    expect((fastError as Error).message).toContain('unknown to this harness')
  })

  it('matches on a torn final frame with recovered complete records', async () => {
    const root = await freshRoot()
    const header = meta('slice-torn', '/work')
    const ctx = await mount(root)
    const handle = await ctx.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const path = logPath(root, header.cwd, header.id, 'zstd')
    const committed = await readFile(path)
    const tornEvents: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(6), time: 7, data: { turn: 2 } },
      { type: 'turn/end', seq: SessionSeq(7), time: 8, data: { turn: 2, reason: { kind: 'completed' } } },
    ]
    await writeFile(path, Buffer.concat([committed, await tornFrame(tornEvents.map(event => JSON.stringify(event)).join('\n') + '\n')]))
    const fast = await mount(root, { readSliceBudgetMs: 0.001 })
    const slow = await mount(root, { readSliceBudgetMs: 60_000 })
    const a = await readLog(fast, header.id, path)
    const b = await readLog(slow, header.id, path)
    expect(a).toEqual(b)
    expect(a.tornTruncateTo).toBeDefined()
    expect(a.recoveredTail.length).toBeGreaterThan(0)
  })

  it('matches on a 24,000-event log', async () => {
    const root = await freshRoot()
    const ctx = await mount(root)
    const header = await writeLargeLog(ctx, 'slice-large', 24_000)
    const fast = await mount(root, { readSliceBudgetMs: 0.001 })
    const slow = await mount(root, { readSliceBudgetMs: 60_000 })
    expect(await readLog(fast, header.id)).toEqual(await readLog(slow, header.id))
  }, 60_000)
})

interface OccupationReport {
  readonly maxSyncCpuMs: number
  readonly maxGapMs: number
  readonly eventLoopDelayMaxMs: number
  readonly readWallMs: number
  readonly openMs: number
  readonly readMs: number
}

/** Run the occupation probe in a plain main-thread child so worker-thread timer delivery does not bias the measurement. */
function runOccupationProbe(root: string, id: SessionId): Promise<OccupationReport> {
  const fixture = join(import.meta.dirname, 'fixtures', 'cold-read-occupation.ts')
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--import',
      import.meta.resolve('tsx/esm'),
      fixture,
      root,
      id,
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
      if (code !== 0) {
        reject(new Error(`occupation probe failed with code ${String(code)}: ${stderr}`))
        return
      }
      try {
        resolve(JSON.parse(stdout.trim().split('\n').findLast(line => line.startsWith('{')) ?? '') as OccupationReport)
      } catch (error: unknown) {
        reject(new Error(`occupation probe returned invalid output: ${stdout}`, { cause: error }))
      }
    })
  })
}

describe('worker decode handler', () => {
  it('streams header, parsed rows, parse-failure rows, completion, and torn bytes directly', async () => {
    const root = await freshRoot()
    const ctx = await mount(root)
    const header = meta('direct-decode', '/work')
    const handle = await ctx.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const path = logPath(root, header.cwd, header.id, 'zstd')
    const committed = await readFile(path)
    const ordinary: ReadWorkerItem[] = []
    for await (const item of decodeStoredLog({ path })) ordinary.push(item)
    expect(ordinary[0]?.kind).toBe('header')
    expect(ordinary.filter(item => item.kind === 'row')).toHaveLength(6)
    expect(ordinary.at(-1)?.kind).toBe('complete')

    const invalidRow = await compressZstdFrame('not-json\n')
    const torn = await tornFrame('{"type":"turn/start","seq":6}\n')
    const corruptedPath = join(root, 'invalid-row-torn.zstd')
    await writeFile(corruptedPath, Buffer.concat([committed, invalidRow, torn]))
    const malformed: ReadWorkerItem[] = []
    for await (const item of decodeStoredLog({ path: corruptedPath })) malformed.push(item)
    expect(malformed.some(item => item.kind === 'row' && !item.parsed)).toBe(true)
    expect(malformed.some(item => item.kind === 'torn')).toBe(true)
  })

  it('rejects an empty artifact or a frame without a valid session header', async () => {
    const root = await freshRoot()
    const emptyPath = join(root, 'empty.zstd')
    await writeFile(emptyPath, Buffer.alloc(0))
    await expect(async () => {
      for await (const _item of decodeStoredLog({ path: emptyPath })) void _item
    }).rejects.toThrow(/empty or header-less/)
    const badHeaderPath = join(root, 'bad-header.zstd')
    await writeFile(badHeaderPath, await compressZstdFrame('not\na one-line header\n'))
    await expect(async () => {
      for await (const _item of decodeStoredLog({ path: badHeaderPath })) void _item
    }).rejects.toThrow()
  })
})

describe('worker-backed cold reads', () => {
  it('falls back to the sliced path when no worker service is mounted', async () => {
    const root = await freshRoot()
    const setup = await mount(root)
    const header = meta('worker-no-service', '/work')
    const handle = await setup.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const ctx = await mount(root, { workerReadThresholdBytes: 1 })
    expect((await readLog(ctx, header.id)).events).toHaveLength(6)
  })

  it('logs a local warning when the worker pool cannot be created', async () => {
    const root = await freshRoot()
    const setup = await mount(root)
    const header = meta('worker-pool-unavailable', '/work')
    const handle = await setup.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const ctx = new Context()
    contexts.push(ctx)
    const warn = vi.spyOn(ctx.logger, 'warn')
    ctx.provide('workerPool', {
      pool: () => { throw new Error('pool creation refused') },
    } as never)
    await ctx.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1 })
    expect((await readLog(ctx, header.id)).events).toHaveLength(6)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('worker pool unavailable'))
  })

  it('rejects malformed worker item streams and non-worker failures as corruption', async () => {
    const root = await freshRoot()
    const setup = await mount(root)
    const header = meta('worker-malformed-stream', '/work')
    const handle = await setup.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const headerLength = new TextEncoder().encode(`${JSON.stringify(toHeaderLine(header))}\n`).byteLength
    const rowLength = Buffer.byteLength(JSON.stringify(oneTurnLog()[0])) + 1
    const cases: readonly { readonly label: RegExp; readonly stream: FakeWorkerStream }[] = [
      {
        label: /duplicate header frame|invalid response|worker failed/,
        stream: async function* () {
          yield []
          yield [headerItem(header)]
          yield [headerItem(header)]
        },
      },
      {
        label: /event row precedes the header frame/,
        stream: async function* () {
          yield [{
            kind: 'row',
            parsed: true,
            value: oneTurnLog()[0],
            endByte: rowLength,
          }]
        },
      },
      {
        label: /complete marker precedes the header frame/,
        stream: async function* () {
          yield [{ kind: 'complete', inputBytes: headerLength }]
        },
      },
      {
        label: /empty or header-less/,
        stream: async function* () {
          yield []
        },
      },
      {
        label: /empty or header-less/,
        stream: async function* () {
          yield [headerItem(header)]
        },
      },
      {
        label: /torn JSONL record/,
        stream: async function* () {
          yield [headerItem(header)]
          yield [{ kind: 'row', parsed: false, endByte: headerLength + 5 }]
          yield [{ kind: 'complete', inputBytes: headerLength + 5 }]
        },
      },
      {
        label: /plain worker stream failure/,
        stream: async function* () {
          throw new Error('plain worker stream failure')
        },
      },
      {
        label: /handler failed without an Error cause/,
        stream: async function* () {
          throw new WorkerPoolError('handler failed without an Error cause', 'WORKER_POOL_HANDLER_FAILED', {
            cause: 'not-an-error',
            handlerMessage: 'ctx',
          })
        },
      },
    ]
    for (const entry of cases) {
      const ctx = await mountFakeWorker(root, entry.stream)
      await expect(readLog(ctx, header.id)).rejects.toThrow(entry.label)
    }
  })

  it('keeps an abort-coded worker failure typed when no signal is aborted', async () => {
    const root = await freshRoot()
    const setup = await mount(root)
    const header = meta('worker-abort-code', '/work')
    const handle = await setup.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const ctx = await mountFakeWorker(root, async function* () {
      throw new WorkerPoolError('worker aborted without a signal', 'WORKER_POOL_ABORTED')
    })
    const error = await readLog(ctx, header.id).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(WorkerPoolError)
    expect((error as WorkerPoolError).code).toBe('WORKER_POOL_ABORTED')
  })

  it('falls back to the sliced path when the artifact revision changes during worker decode', async () => {
    const root = await freshRoot()
    const setup = await mount(root)
    const header = meta('worker-revision-change', '/work')
    const handle = await setup.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const path = logPath(root, header.cwd, header.id, 'zstd')
    const headerLength = new TextEncoder().encode(`${JSON.stringify(toHeaderLine(header))}\n`).byteLength
    const ctx = await mountFakeWorker(root, async function* (_handler, input) {
      yield [headerItem(header)]
      const future = new Date(Date.now() + 5_000)
      await utimes(input.path, future, future)
      yield [{ kind: 'complete', inputBytes: headerLength }]
    })
    const read = await readStoredLog(ctx, path, header.id)
    expect(read.events).toHaveLength(6)
  })

  it('reads many consecutive logs through one reused worker with small batches', async () => {
    const root = await freshRoot()
    const writer = await mount(root)
    // 48 and 98 rows give 50 and 100 stream items (header, rows, completion marker), exact batch multiples.
    const rowCounts = [48, 98, 100, 101, 148, 150, 52, 60]
    const headers: SessionHeader[] = []
    for (const [index, count] of rowCounts.entries()) {
      headers.push(await writeLargeLog(writer, 'worker-reuse-' + String(index), count, 50))
    }
    const sliced = await mount(root, { workerReadThresholdBytes: 1_000_000_000 })
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(WorkerPoolService, { defaultTaskTimeoutMs: 4_000 })
    await ctx.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1, workerBatchEvents: 50 })
    for (let pass = 0; pass < 2; pass += 1) {
      for (const [index, header] of headers.entries()) {
        const read = await readLog(ctx, header.id)
        expect(read.events.length, 'pass ' + String(pass) + ' log ' + String(index)).toBe(rowCounts[index])
        expect(read).toEqual(await readLog(sliced, header.id))
      }
    }
  }, 60_000)

  it('validates worker configuration fields naming the field', async () => {
    for (const [field, value] of [
      ['workerReadThresholdBytes', 0],
      ['workerReadThresholdBytes', 1.5],
      ['workerBatchEvents', 0],
      ['workerBatchEvents', -2],
    ] as const) {
      const root = await freshRoot()
      const ctx = new Context()
      contexts.push(ctx)
      await expect(ctx.plugin(JsonlSessionPersistence, { root, [field]: value }))
        .rejects.toThrow(new RegExp(field))
    }
  })

  it('matches the sliced path for an ordinary log, unknown event type, torn frame, and large log', async () => {
    const root = await freshRoot()
    const ctx = await mount(root)
    const header = await writeLargeLog(ctx, 'worker-equal', 500, 50)
    const sliced = await mount(root, { readSliceBudgetMs: 60_000, workerReadThresholdBytes: 1_000_000_000 })
    const workerCtx = new Context()
    contexts.push(workerCtx)
    await workerCtx.plugin(WorkerPoolService)
    await workerCtx.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1, workerBatchEvents: 7 })
    expect(await readLog(workerCtx, header.id)).toEqual(await readLog(sliced, header.id))
    // A revision change bypasses the memoized log and reuses the lazily created worker pool.
    const path = logPath(root, header.cwd, header.id, 'zstd')
    const bumped = new Date(Date.now() + 5_000)
    await utimes(path, bumped, bumped)
    expect(await readLog(workerCtx, header.id)).toEqual(await readLog(sliced, header.id))

    // Torn final frame equality including recovered records.
    const committed = await readFile(path)
    const nextSeq = 500
    const tornEvents = [
      { type: 'turn/start', seq: nextSeq, time: 1000, data: { turn: 249 } },
      { type: 'turn/end', seq: nextSeq + 1, time: 1001, data: { turn: 249, reason: { kind: 'completed' } } },
    ]
    await writeFile(path, Buffer.concat([committed, await tornFrame(tornEvents.map(event => JSON.stringify(event)).join('\n') + '\n')]))
    // Attach a worker-pool service to this backend before opening a fresh handle.
    const workerTornPoolCtx = new Context()
    contexts.push(workerTornPoolCtx)
    await workerTornPoolCtx.plugin(WorkerPoolService)
    await workerTornPoolCtx.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1, workerBatchEvents: 7 })
    const a = await readLog(workerTornPoolCtx, header.id, path)
    const b = await readLog(sliced, header.id, path)
    expect(a).toEqual(b)
    expect(a.tornTruncateTo).toBeDefined()
    expect(a.recoveredTail.length).toBeGreaterThan(0)
  })

  it('reports an unknown required event type identically through the worker path', async () => {
    const root = await freshRoot()
    const header = meta('worker-unknown', '/work')
    const directory = sessionDir(root, header.cwd, header.id)
    await mkdir(directory, { recursive: true })
    const unknown = { type: 'future/unknown', seq: SessionSeq(6), time: 7, data: {} }
    const frames = [
      await compressZstdFrame(`${JSON.stringify(toHeaderLine(header))}\n`),
      await compressZstdFrame(`${[...oneTurnLog().map(event => JSON.stringify(event)), JSON.stringify(unknown)].join('\n')}\n`),
    ]
    await writeFile(logPath(root, header.cwd, header.id, 'zstd'), Buffer.concat(frames))
    const sliced = await mount(root, { workerReadThresholdBytes: 1_000_000_000 })
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(WorkerPoolService)
    await ctx.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1, workerBatchEvents: 2 })
    const a = await readLog(ctx, header.id).catch((error: unknown) => error)
    const b = await readLog(sliced, header.id).catch((error: unknown) => error)
    expect((a as Error).message).toBe((b as Error).message)
    expect((a as Error).message).toContain('unknown to this harness')
  })

  it('falls back to the sliced path with a local warning on worker start failure', async () => {
    const root = await freshRoot()
    const ctx = await mount(root)
    const header = meta('worker-start-failure', '/work')
    const handle = await ctx.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const failing = new Context()
    contexts.push(failing)
    const warn = vi.spyOn(failing.logger, 'warn')
    failing.provide('workerPool', {
      pool: () => ({
        name: 'failing',
        size: 1,
        stats: { workers: 0, busy: 0, queued: 0, running: 0 },
        run: () => Promise.reject(new Error('unused')),
        dispose: () => Promise.resolve(),
        stream: async function* (): AsyncGenerator<readonly ReadWorkerItem[], void, void> {
          throw new WorkerPoolError('cannot start worker', 'WORKER_POOL_WORKER_CRASHED', { startup: true })
          yield []
        },
      }),
    } as never)
    await failing.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1 })
    const loaded = await readLog(failing, header.id)
    expect((loaded as { events: readonly SessionEvent[] }).events).toHaveLength(6)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('falling back to sliced main-thread decode')
  })

  it('fails the read, delivering no partial log, when the worker crashes after the first batch', async () => {
    const root = await freshRoot()
    const ctx = await mount(root)
    const header = meta('worker-mid-crash', '/work')
    const handle = await ctx.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const failing = new Context()
    contexts.push(failing)
    const headerBytes = new TextEncoder().encode(`${JSON.stringify(toHeaderLine(header))}\n`)
    failing.provide('workerPool', {
      pool: () => ({
        name: 'failing',
        size: 1,
        stats: { workers: 0, busy: 0, queued: 0, running: 0 },
        run: () => Promise.reject(new Error('unused')),
        dispose: () => Promise.resolve(),
        stream: async function* (): AsyncGenerator<readonly ReadWorkerItem[], void, void> {
          yield [{ kind: 'header', bytes: headerBytes }]
          throw new WorkerPoolError('worker crashed', 'WORKER_POOL_WORKER_CRASHED', { startup: false })
        },
      }),
    } as never)
    await failing.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1, workerBatchEvents: 1 })
    const error = await readLog(failing, header.id).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(WorkerPoolError)
    expect((error as WorkerPoolError).code).toBe('WORKER_POOL_WORKER_CRASHED')
    expect((error as WorkerPoolError).startup).toBe(false)
  })

  it('rejects an aborted worker read with the abort reason and delivers no later batch', async () => {
    const root = await freshRoot()
    const ctx = await mount(root)
    const header = meta('worker-abort', '/work')
    const handle = await ctx.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const failing = new Context()
    contexts.push(failing)
    const headerBytes = new TextEncoder().encode(`${JSON.stringify(toHeaderLine(header))}\n`)
    failing.provide('workerPool', {
      pool: () => ({
        name: 'failing',
        size: 1,
        stats: { workers: 0, busy: 0, queued: 0, running: 0 },
        run: () => Promise.reject(new Error('unused')),
        dispose: () => Promise.resolve(),
        stream: (_handler: string, _input: unknown, options?: { signal?: AbortSignal }): AsyncIterable<readonly ReadWorkerItem[]> => ({
          [Symbol.asyncIterator](): AsyncIterator<readonly ReadWorkerItem[]> {
            let step = 0
            return {
              next: async () => {
                if (step === 0 && options?.signal?.aborted !== true) {
                  step = 1
                  return { value: [{ kind: 'header', bytes: headerBytes }], done: false }
                }
                if (step === 1) {
                  const signal = options?.signal
                  if (signal?.aborted === true) {
                    throw new WorkerPoolError('aborted', 'WORKER_POOL_ABORTED', { cause: signal.reason })
                  }
                  await new Promise<never>((_resolve, reject) => {
                    signal?.addEventListener('abort', () => {
                      reject(new WorkerPoolError('aborted', 'WORKER_POOL_ABORTED', { cause: signal.reason }))
                    }, { once: true })
                  })
                }
                return { value: undefined, done: true }
              },
            }
          },
        }),
      }) as never,
    } as never)
    await failing.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1 })
    const controller = new AbortController()
    const reason = new Error('cancel-worker-read')
    const pending = readStoredLog(failing, logPath(root, header.cwd, header.id, 'zstd'), header.id, controller.signal)
    setTimeout(() => { controller.abort(reason) }, 20)
    await expect(pending).rejects.toBe(reason)
  })

  it('maps a worker handler failure to the existing corruption error', async () => {
    const root = await freshRoot()
    const ctx = await mount(root)
    const header = meta('worker-handler-failure', '/work')
    const handle = await ctx.sessionPersistence.create(header)
    try {
      await handle.append(oneTurnLog())
    } finally {
      await handle.close()
    }
    const failing = new Context()
    contexts.push(failing)
    failing.provide('workerPool', {
      pool: () => ({
        name: 'failing',
        size: 1,
        stats: { workers: 0, busy: 0, queued: 0, running: 0 },
        run: () => Promise.reject(new Error('unused')),
        dispose: () => Promise.resolve(),
        stream: async function* (): AsyncGenerator<readonly ReadWorkerItem[], void, void> {
          throw new WorkerPoolError('worker handler failed', 'WORKER_POOL_HANDLER_FAILED', {
            cause: new Error('corrupt Zstandard session log: invalid frame magic'),
            handlerMessage: 'corrupt Zstandard session log: invalid frame magic',
          })
          yield []
        },
      }),
    } as never)
    await failing.plugin(JsonlSessionPersistence, { root, workerReadThresholdBytes: 1 })
    await expect(readStoredLog(failing, logPath(root, header.cwd, header.id, 'zstd'), header.id))
      .rejects.toThrow(/corrupt Zstandard session log: invalid frame magic/)
  })
})

/** Reference-machine longest synchronous run, in milliseconds, for a sliced cold read. */
const EXPECTED_LONGEST_RUN_MS = 16
/**
 * The same CI conversion the benchmarks apply (benchmarks/support/calibration.ts): a shared runner is
 * about twice as slow as the reference machine and the budget keeps 25% headroom. The scaled budget
 * still fails the 324 ms burst this reader replaced; benchmarks/session-cold-read holds the strict gate.
 */
const LONGEST_RUN_BUDGET_MS = Math.ceil(EXPECTED_LONGEST_RUN_MS * 2 * 1.25)

describe('main-thread occupation while reading cold', () => {
  it('keeps the longest synchronous run within the CI-scaled 16 ms budget on a deterministic 24,000-event log', async () => {
    const root = await freshRoot()
    const ctx = await mount(root)
    const header = await writeLargeLog(ctx, 'slice-occupation', 24_000)
    const report = await runOccupationProbe(root, header.id)
    console.log(JSON.stringify({ benchmark: 'cold-read-sliced-24000', ...report }))
    expect(report.maxSyncCpuMs).toBeLessThanOrEqual(LONGEST_RUN_BUDGET_MS)
  }, 120_000)
})
