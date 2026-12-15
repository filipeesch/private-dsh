import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import WorkerPoolService, { WorkerPoolError, type WorkerPool, type WorkerPoolOptions } from '../src/index.ts'

const ENTRY = pathToFileURL(join(import.meta.dirname, 'fixtures', 'worker.ts'))
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

async function mount(config: ConstructorParameters<typeof WorkerPoolService>[1] = {}): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(WorkerPoolService, config)
  return ctx
}

function makePool(ctx: Context, overrides: Partial<WorkerPoolOptions> = {}): WorkerPool {
  return ctx.workerPool.pool({
    name: 'test-pool',
    entry: ENTRY,
    idleTimeoutMs: 5_000,
    taskTimeoutMs: 5_000,
    ...overrides,
  })
}

/** Copy the batch carried by one non-final iterator result. */
function batchValues(result: IteratorResult<readonly number[]>): number[] {
  return result.done === true ? [] : [...result.value]
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function rejection(promise: Promise<unknown>): Promise<WorkerPoolError> {
  try {
    await promise
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(WorkerPoolError)
    return error as WorkerPoolError
  }
  throw new Error('expected rejection')
}

describe('worker-pool service and configuration', () => {
  it('uses validated defaults for direct construction and every resource limit field', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const service = new WorkerPoolService(ctx, {})
    const configured = service.pool({
      name: 'configured-limits',
      entry: ENTRY,
      resourceLimits: {
        maxOldGenerationSizeMb: 64,
        maxYoungGenerationSizeMb: 16,
        codeRangeSizeMb: 16,
        stackSizeMb: 2,
      },
    })
    await expect(configured.run('echo', 'configured')).resolves.toBe('configured')
    await configured.dispose()
    const defaults = service.pool({ name: 'defaulted', entry: ENTRY })
    await expect(defaults.run('echo', 'defaulted')).resolves.toBe('defaulted')
    await defaults.dispose()
  })

  it('disposes pools through the service fiber when the caller context survives', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const fiber = await ctx.plugin(WorkerPoolService, {})
    const pool = ctx.workerPool.pool({ name: 'service-owned', entry: ENTRY, idleTimeoutMs: 5_000 })
    await expect(pool.run('echo', 1)).resolves.toBe(1)
    await fiber.dispose()
    expect(pool.stats.workers).toBe(0)
  })

  it('runs an exported handler in a pool owned by the calling context', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    expect(pool.name).toBe('test-pool')
    expect(pool.size).toBe(1)
    await expect(pool.run('echo', { value: 7 })).resolves.toEqual({ value: 7 })
    expect(pool.stats).toMatchObject({ workers: 1, busy: 0, queued: 0, running: 0 })
    await pool.dispose()
    expect(pool.stats.workers).toBe(0)
  })

  it('disposes its workers and rejects pending calls when the owning context is disposed', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const running = pool.run('delayed', { ms: 500, value: 'late' })
    const queued = pool.run('echo', 1)
    const runningError = rejection(running)
    const queuedError = rejection(queued)
    await delay(10)
    await ctx.fiber.dispose()
    contexts.length = 0
    expect((await runningError).code).toBe('WORKER_POOL_DISPOSED')
    expect((await queuedError).code).toBe('WORKER_POOL_DISPOSED')
    expect(pool.stats.workers).toBe(0)
  })

  it('validates service and pool configuration naming the field', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await expect(ctx.plugin(WorkerPoolService, { maxWorkers: 0 })).rejects.toThrow(/maxWorkers/)
    const valid = await mount({ maxWorkers: 2 })
    expect(() => makePool(valid, { size: 3 })).toThrow(/ceiling/)
    expect(() => makePool(valid, { name: ' ' })).toThrow(/name/)
    expect(() => makePool(valid, { maxQueue: -1 })).toThrow(/maxQueue/)
    expect(() => makePool(valid, { idleTimeoutMs: 0 })).toThrow(/idleTimeoutMs/)
    expect(() => makePool(valid, { taskTimeoutMs: 1.5 })).toThrow(/taskTimeoutMs/)
    expect(() => makePool(valid, { entry: 'https://example.invalid/worker.js' })).toThrow(/file URL/)
    expect(() => makePool(valid, { resourceLimits: { maxOldGenerationSizeMb: 0 } })).toThrow(/maxOldGenerationSizeMb/)
  })

  it('enforces the global worker ceiling across pools', async () => {
    const ctx = await mount({ maxWorkers: 2 })
    const first = makePool(ctx, { name: 'first', size: 2 })
    expect(() => makePool(ctx, { name: 'second', size: 1 })).toThrow(/global worker ceiling/)
    await first.dispose()
    const second = makePool(ctx, { name: 'second', size: 2 })
    await expect(second.run('echo', 'ok')).resolves.toBe('ok')
  })

  it('rejects a blank handler name', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    expect(() => pool.run('', 1)).toThrow(/handler name/)
    expect(() => pool.stream('', 1)).toThrow(/handler name/)
  })

  it('reports a missing handler as a handler failure', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const error = await rejection(pool.run('missing', 1))
    expect(error.code).toBe('WORKER_POOL_HANDLER_FAILED')
    expect(error.handlerMessage).toContain('not exported')
  })

  it('wraps a missing worker entry as a startup crash', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-worker-pool-'))
    try {
      const ctx = await mount()
      const pool = makePool(ctx, { entry: pathToFileURL(join(root, 'missing.ts')) })
      const error = await rejection(pool.run('echo', 1))
      expect(error.code).toBe('WORKER_POOL_WORKER_CRASHED')
      expect(error.startup).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects malformed worker protocol messages as crashes and replaces the worker', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const cases: readonly (() => Promise<unknown>)[] = [
      () => pool.run('raw', { posts: [{ message: 'not-an-object' }] }),
      () => pool.run('raw', { posts: [{ message: { type: 'bogus' }, withCurrentId: true }] }),
      () => pool.run('raw', { posts: [{ message: { type: 'result', id: 999 } }] }),
      () => pool.run('raw', { posts: [{ message: { type: 'batch', items: [] }, withCurrentId: true }] }),
      () => pool.run('raw', { posts: [{ message: { type: 'done' }, withCurrentId: true }] }),
      async () => {
        const iterator = pool.stream('rawStream', {
          posts: [{ message: { type: 'result' }, withCurrentId: true }],
        })[Symbol.asyncIterator]()
        return iterator.next()
      },
      async () => {
        const iterator = pool.stream('rawStream', {
          posts: [{ message: { type: 'batch', items: 'not-an-array' }, withCurrentId: true }],
        })[Symbol.asyncIterator]()
        return iterator.next()
      },
    ]
    for (const runCase of cases) {
      const error = await rejection(runCase())
      expect(error.code).toBe('WORKER_POOL_WORKER_CRASHED')
      expect(error.startup).toBe(false)
      await expect(pool.run('echo', 'next')).resolves.toBe('next')
    }
  })

  it('ignores late protocol messages addressed to an idle worker', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    await expect(pool.run('postLater', {
      ms: 20,
      messages: [
        { type: 'batch', items: [] },
        { type: 'result', value: 1 },
        { type: 'done' },
        { type: 'error', error: 'ignored' },
      ],
    })).resolves.toBe('scheduled')
    await delay(80)
    expect(pool.stats.workers).toBe(1)
    await expect(pool.run('echo', 'still-alive')).resolves.toBe('still-alive')
  })

  it('treats an unknown late message as a protocol crash', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    await expect(pool.run('postLater', { ms: 20, messages: [{ type: 'bogus' }] })).resolves.toBe('scheduled')
    await delay(80)
    expect(pool.stats.workers).toBe(0)
    await expect(pool.run('echo', 'recovered')).resolves.toBe('recovered')
  })

  it('maps a non-Error handler protocol failure to default handler metadata', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const error = await rejection(pool.run('raw', {
      posts: [{ message: { type: 'error', error: 'plain failure' }, withCurrentId: true }],
    }))
    expect(error.code).toBe('WORKER_POOL_HANDLER_FAILED')
    expect(error.handlerCode).toBeUndefined()
    expect(error.handlerMessage).toBe('worker handler failed')
    expect((error.cause as Error).name).toBe('Error')
  })

  it('marks a protocol error before the ready message as a startup failure', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, {
      entry: pathToFileURL(join(import.meta.dirname, 'fixtures', 'malformed-startup-worker.mjs')),
    })
    const error = await rejection(pool.run('echo', 1))
    expect(error.code).toBe('WORKER_POOL_WORKER_CRASHED')
    expect(error.startup).toBe(true)
  })

  it('maps a send failure and keeps the worker usable afterwards', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const spy = vi.spyOn(Worker.prototype, 'postMessage')
    try {
      spy.mockImplementationOnce(() => { throw new Error('send boom') })
      const error = await rejection(pool.run('echo', 1))
      expect(error.code).toBe('WORKER_POOL_HANDLER_FAILED')
      expect(error.handlerMessage).toBe('send boom')
      spy.mockImplementationOnce(() => { throw 'raw send boom' })
      const rawError = await rejection(pool.run('echo', 1))
      expect(rawError.handlerMessage).toBe('raw send boom')
      await expect(pool.run('echo', 'after-send-failure')).resolves.toBe('after-send-failure')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('bounds, ordering, and cancellation', () => {
  it('queues calls beyond the pool size in arrival order and rejects when the queue is full', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { size: 1, maxQueue: 1 })
    const first = pool.run('delayed', { ms: 60, value: 'first' })
    const second = pool.run('delayed', { ms: 10, value: 'second' })
    await delay(5)
    expect(pool.stats.queued).toBe(1)
    expect(pool.stats.running).toBe(1)
    const full = await rejection(pool.run('echo', 'third'))
    expect(full.code).toBe('WORKER_POOL_QUEUE_FULL')
    await expect(first).resolves.toBe('first')
    await expect(second).resolves.toBe('second')
  })

  it('never runs two same-key calls concurrently and orders them after earlier calls', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { size: 2 })
    const started = Date.now()
    const first = pool.run('delayed', { ms: 80, value: 'first' }, { key: 'shared' })
    const second = pool.run('delayed', { ms: 20, value: 'second' }, { key: 'shared' })
    await expect(first).resolves.toBe('first')
    await expect(second).resolves.toBe('second')
    expect(Date.now() - started).toBeGreaterThanOrEqual(90)
    expect(pool.stats.workers).toBeLessThanOrEqual(2)
  })

  it('aborts a queued call without running it and removes it from the queue', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { size: 1 })
    const first = pool.run('delayed', { ms: 40, value: 'first' })
    const controller = new AbortController()
    const queued = pool.run('echo', 'never', { signal: controller.signal })
    controller.abort(new Error('cancel-queued'))
    const error = await rejection(queued)
    expect(error.code).toBe('WORKER_POOL_ABORTED')
    expect((error.cause as Error).message).toBe('cancel-queued')
    expect(pool.stats.queued).toBe(0)
    await expect(first).resolves.toBe('first')
  })

  it('aborts a running call by terminating its worker and replaces it lazily', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { size: 1 })
    const controller = new AbortController()
    const running = pool.run('delayed', { ms: 500, value: 'never' }, { signal: controller.signal })
    await delay(10)
    controller.abort()
    expect((await rejection(running)).code).toBe('WORKER_POOL_ABORTED')
    expect(pool.stats.workers).toBe(0)
    await expect(pool.run('echo', 'next')).resolves.toBe('next')
    expect(pool.stats.workers).toBe(1)
  })

  it('completes a successful call that carries an un-aborted signal', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const controller = new AbortController()
    await expect(pool.run('echo', 'signal-ok', { signal: controller.signal })).resolves.toBe('signal-ok')
  })

  it('rejects an already-aborted signal before queueing', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const controller = new AbortController()
    controller.abort(new Error('already'))
    expect((await rejection(pool.run('echo', 1, { signal: controller.signal }))).code).toBe('WORKER_POOL_ABORTED')
    expect(pool.stats.queued).toBe(0)
  })

  it('reports string abort reasons and bare aborts with the matching cause', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const stringController = new AbortController()
    stringController.abort('string-reason')
    const stringError = await rejection(pool.run('echo', 1, { signal: stringController.signal }))
    expect(stringError.message).toBe('worker call aborted: string-reason')
    expect(stringError.cause).toBe('string-reason')
    const objectController = new AbortController()
    objectController.abort({ code: 'custom-reason' })
    const objectError = await rejection(pool.run('echo', 1, { signal: objectController.signal }))
    expect(objectError.message).toBe('worker call aborted: {"code":"custom-reason"}')
    const bareController = new AbortController()
    bareController.abort()
    Object.defineProperty(bareController.signal, 'reason', { value: undefined, configurable: true })
    const bareError = await rejection(pool.run('echo', 1, { signal: bareController.signal }))
    expect(bareError.message).toBe('worker call aborted')
    expect(bareError.cause).toBeUndefined()
  })

  it('ignores a rejected termination while disposing', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    await expect(pool.run('echo', 'before-dispose')).resolves.toBe('before-dispose')
    const spy = vi.spyOn(Worker.prototype, 'terminate').mockRejectedValueOnce(new Error('dispose termination rejected'))
    try {
      await pool.dispose()
      expect(spy).toHaveBeenCalledTimes(1)
      expect(pool.stats.workers).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('rejects calls submitted after disposal and makes disposal idempotent', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const [first, second] = await Promise.all([pool.dispose(), pool.dispose()])
    expect(first).toBeUndefined()
    expect(second).toBeUndefined()
    expect((await rejection(pool.run('echo', 1))).code).toBe('WORKER_POOL_DISPOSED')
    const iterator = pool.stream('range', { count: 1 })[Symbol.asyncIterator]()
    expect((await rejection(iterator.next())).code).toBe('WORKER_POOL_DISPOSED')
  })
})

describe('typed failures, limits, and replacement', () => {
  it('preserves a handler code and message in a handler failure', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const error = await rejection(pool.run('fail', { message: 'bad input', code: 'FIXTURE_CODE' }))
    expect(error.code).toBe('WORKER_POOL_HANDLER_FAILED')
    expect(error.handlerCode).toBe('FIXTURE_CODE')
    expect(error.handlerMessage).toBe('bad input')
    const cause = error.cause as Error & { code?: string }
    expect(cause.message).toBe('bad input')
    expect(cause.code).toBe('FIXTURE_CODE')
    await expect(pool.run('echo', 'worker survives')).resolves.toBe('worker survives')
  })

  it('times out a long call and runs the next call on a replacement worker', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const error = await rejection(pool.run('delayed', { ms: 500, value: 'late' }, { timeoutMs: 15, key: 'timeout-key' }))
    expect(error.code).toBe('WORKER_POOL_TIMEOUT')
    expect(pool.stats.workers).toBe(0)
    await expect(pool.run('echo', 'fresh')).resolves.toBe('fresh')
  })

  it('reports an unexpected worker exit as a crash and replaces the worker', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const error = await rejection(pool.run('crash', undefined))
    expect(error.code).toBe('WORKER_POOL_WORKER_CRASHED')
    expect(error.startup).toBe(false)
    await expect(pool.run('echo', 'recovered')).resolves.toBe('recovered')
  })

  it('maps heap exhaustion to an out-of-memory error and replaces the worker', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { resourceLimits: { maxOldGenerationSizeMb: 16 }, taskTimeoutMs: 20_000 })
    const error = await rejection(pool.run('exhaust', undefined))
    expect(error.code).toBe('WORKER_POOL_OUT_OF_MEMORY')
    await expect(pool.run('echo', 'after-oom')).resolves.toBe('after-oom')
  }, 30_000)

  it('transfers input buffers listed in the transfer option', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const bytes = new Uint8Array(1024)
    const buffer = bytes.buffer
    await expect(pool.run('byteLength', { bytes }, { transfer: [buffer] })).resolves.toBe(1024)
    expect(buffer.byteLength).toBe(0)
  })

  it('terminates an idle worker after the idle timeout', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { idleTimeoutMs: 30 })
    await expect(pool.run('echo', 1)).resolves.toBe(1)
    expect(pool.stats.workers).toBe(1)
    await delay(120)
    expect(pool.stats.workers).toBe(0)
  })

  it('ignores a rejected worker termination during replacement', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const spy = vi.spyOn(Worker.prototype, 'terminate').mockImplementationOnce(
      () => Promise.reject(new Error('terminate rejected')),
    )
    try {
      const error = await rejection(pool.run('crash', undefined, { key: 'crash-key', signal: new AbortController().signal }))
      expect(error.code).toBe('WORKER_POOL_WORKER_CRASHED')
      expect(spy).toHaveBeenCalledTimes(1)
      await expect(pool.run('echo', 'after-terminate-rejection')).resolves.toBe('after-terminate-rejection')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('separately bundled worker entries', () => {
  it('runs a pure function over a batched input from an ESM worker resolved by file URL outside tsconfig paths', async () => {
    const ctx = await mount()
    const entry = pathToFileURL(join(import.meta.dirname, 'fixtures', 'sample-worker.mjs'))
    const pool = makePool(ctx, { name: 'sample-esm', entry })
    await expect(pool.run('sumBatch', { numbers: [1, 2, 3, 4] })).resolves.toBe(10)
    const batches: number[][] = []
    for await (const batch of pool.stream<number>('countdown', { from: 5 }, { batchSize: 2 })) {
      batches.push([...batch])
    }
    expect(batches).toEqual([[5, 4], [3, 2], [1]])
  })

  it('accepts a path string and resolves a CommonJS worker module by file URL', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { name: 'sample-cjs', entry: join(import.meta.dirname, 'fixtures', 'sample-worker.cjs') })
    await expect(pool.run('double', { value: 21 })).resolves.toBe(42)
  })
})

describe('streaming with backpressure', () => {
  it('delivers batches of at most the requested size in order', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const batches: number[][] = []
    for await (const batch of pool.stream<number>('range', { count: 25 }, { batchSize: 10 })) {
      batches.push([...batch])
    }
    expect(batches.map(batch => batch.length)).toEqual([10, 10, 5])
    expect(batches.flat()).toEqual(Array.from({ length: 25 }, (_, index) => index))
  })

  it('pauses the worker when the consumer reads slowly', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const counter = new SharedArrayBuffer(4)
    const iterator = pool.stream<number>(
      'range',
      { count: 1_000, counter },
      { batchSize: 10 },
    )[Symbol.asyncIterator]()
    await delay(100)
    expect(Atomics.load(new Int32Array(counter), 0)).toBeLessThanOrEqual(20)
    const first = await iterator.next()
    expect(first.done).toBe(false)
    await delay(100)
    expect(Atomics.load(new Int32Array(counter), 0)).toBeLessThanOrEqual(30)
    await iterator.return?.()
  })

  it('cancels a running stream on abort and delivers no later batch', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const controller = new AbortController()
    const iterator = pool.stream<number>(
      'range',
      { count: 1_000 },
      { batchSize: 10, signal: controller.signal },
    )[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.done).toBe(false)
    controller.abort(new Error('stop-stream'))
    await expect(iterator.next()).rejects.toMatchObject({ code: 'WORKER_POOL_ABORTED' })
    expect(pool.stats.workers).toBe(0)
    await expect(pool.run('echo', 'ok')).resolves.toBe('ok')
  })

  it('starts every stream on a reused worker with the full credit window', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { size: 1, taskTimeoutMs: 2_000 })
    const counts = [100, 95, 100, 37, 50, 10, 200, 99]
    for (const [index, count] of counts.entries()) {
      const delayMs = index % 2 === 0 ? 0 : 5
      let received = 0
      for await (const batch of pool.stream<number>('range', { count }, { batchSize: 10 })) {
        received += batch.length
        if (delayMs > 0) await delay(delayMs)
      }
      expect(received, 'stream ' + String(index) + ' of ' + String(count) + ' items').toBe(count)
    }
    expect(pool.stats.workers).toBe(1)
  }, 30_000)

  it('keeps backpressure for every stream that reuses a worker', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { size: 1, taskTimeoutMs: 5_000 })
    for (let round = 0; round < 3; round += 1) {
      const counter = new SharedArrayBuffer(4)
      const iterator = pool.stream<number>('range', { count: 1_000, counter }, { batchSize: 10 })[Symbol.asyncIterator]()
      await delay(100)
      expect(Atomics.load(new Int32Array(counter), 0), 'round ' + String(round) + ' before the first read').toBeLessThanOrEqual(20)
      expect((await iterator.next()).done).toBe(false)
      await delay(100)
      expect(Atomics.load(new Int32Array(counter), 0), 'round ' + String(round) + ' after one read').toBeLessThanOrEqual(30)
      await iterator.return?.()
    }
  }, 30_000)

  it('runs a new stream on the worker that survives a stream cancelled with return()', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { size: 1, taskTimeoutMs: 2_000 })
    const first = pool.stream<number>('range', { count: 1_000 }, { batchSize: 10 })[Symbol.asyncIterator]()
    expect((await first.next()).done).toBe(false)
    await first.return?.()
    let received = 0
    for await (const batch of pool.stream<number>('range', { count: 60 }, { batchSize: 10 })) received += batch.length
    expect(received).toBe(60)
    let afterRun = 0
    for await (const batch of pool.stream<number>('range', { count: 25 }, { batchSize: 10 })) afterRun += batch.length
    expect(afterRun).toBe(25)
  }, 30_000)

  it('discards buffered batches when a stream is aborted so the next read rejects first', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const controller = new AbortController()
    const iterator = pool.stream<number>(
      'range',
      { count: 1_000 },
      { batchSize: 10, signal: controller.signal },
    )[Symbol.asyncIterator]()
    await delay(150)
    controller.abort(new Error('abort-with-buffer'))
    await expect(iterator.next()).rejects.toMatchObject({ code: 'WORKER_POOL_ABORTED' })
    await expect(iterator.next()).rejects.toMatchObject({ code: 'WORKER_POOL_ABORTED' })
  })

  it('resolves a pending next() as done when return() cancels the stream', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { size: 1 })
    const blocker = pool.run('delayed', { ms: 80, value: 'blocker' })
    const iterator = pool.stream<number>('range', { count: 10 }, { batchSize: 5 })[Symbol.asyncIterator]()
    const pending = iterator.next()
    await iterator.return?.()
    expect(await pending).toEqual({ value: undefined, done: true })
    await expect(blocker).resolves.toBe('blocker')
  })

  it('reports done, not a disposed error, when next() follows return()', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const running = pool.stream<number>('range', { count: 1_000 }, { batchSize: 10 })[Symbol.asyncIterator]()
    expect((await running.next()).done).toBe(false)
    await delay(100)
    expect(await running.return?.()).toEqual({ value: undefined, done: true })
    expect(await running.next()).toEqual({ value: undefined, done: true })
    await expect(pool.run('echo', 'still-usable')).resolves.toBe('still-usable')
  })

  it('rejects a stream handler that does not return an iterable', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const iterator = pool.stream<number>('echo', undefined)[Symbol.asyncIterator]()
    const error = await rejection(iterator.next())
    expect(error.code).toBe('WORKER_POOL_HANDLER_FAILED')
  })

  it('cancels a queued stream on iterator return and exposes the iterator itself', async () => {
    const ctx = await mount()
    const pool = makePool(ctx, { size: 1 })
    const first = pool.run('delayed', { ms: 50, value: 'first' })
    const controller = new AbortController()
    const iterator = pool.stream<number>(
      'range',
      { count: 10 },
      { signal: controller.signal },
    )[Symbol.asyncIterator]()
    const iterable = iterator as AsyncIterableIterator<readonly number[]>
    expect(iterable[Symbol.asyncIterator]()).toBe(iterable)
    expect(pool.stats.queued).toBe(1)
    expect(await iterator.return?.()).toEqual({ value: undefined, done: true })
    expect(pool.stats.queued).toBe(0)
    expect((await iterator.next()).done).toBe(true)
    const unsignalled = pool.stream<number>('range', { count: 10 })[Symbol.asyncIterator]()
    expect(await unsignalled.return?.()).toEqual({ value: undefined, done: true })
    await expect(first).resolves.toBe('first')
  })

  it('rejects with the timeout error instead of delivering batches buffered before it', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const iterator = pool.stream<number>(
      'range',
      { count: 100 },
      { batchSize: 10, timeoutMs: 200 },
    )[Symbol.asyncIterator]()
    await delay(320)
    await expect(iterator.next()).rejects.toMatchObject({ code: 'WORKER_POOL_TIMEOUT' })
  })

  it('marks a completed stream so buffered batches skip the credit message', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const iterator = pool.stream<number>(
      'range',
      { count: 5 },
      { batchSize: 2 },
    )[Symbol.asyncIterator]()
    const batches: number[][] = []
    const first = await iterator.next()
    const second = await iterator.next()
    batches.push(batchValues(first), batchValues(second))
    await delay(50)
    batches.push(batchValues(await iterator.next()))
    expect(batches).toEqual([[0, 1], [2, 3], [4]])
    expect((await iterator.next()).done).toBe(true)
  })

  it('returns from a completed stream without disturbing the idle worker', async () => {
    const ctx = await mount()
    const pool = makePool(ctx)
    const iterator = pool.stream<number>(
      'range',
      { count: 2 },
      { batchSize: 2 },
    )[Symbol.asyncIterator]()
    await iterator.next()
    expect((await iterator.next()).done).toBe(true)
    expect(await iterator.return?.()).toEqual({ value: undefined, done: true })
    expect(pool.stats.workers).toBe(1)
    await expect(pool.run('echo', 'alive')).resolves.toBe('alive')
  })
})
