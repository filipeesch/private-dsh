/**
 * Plugin-usable pool of Node worker threads for CPU-bound work.
 *
 * A plugin creates a named pool over its own ESM worker module, whose named
 * exports are the handlers it runs. Workers live inside the profile process;
 * the pool starts no network listener or outbound connection.
 * @module @deepseek-ai/dsh-worker-pool
 */

import { Worker, type ResourceLimits, type Transferable as NodeTransferable } from 'node:worker_threads'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '@deepseek-ai/dsh-error'

declare module '@deepseek-ai/cordis' {
  interface Context {
    workerPool: WorkerPoolService
  }
}

/** Default maximum workers across all live pools. */
const DEFAULT_MAX_WORKERS = 8
/** Default worker count requested by one pool. */
const DEFAULT_POOL_SIZE = 1
/** Default pending-call limit per pool. */
const DEFAULT_MAX_QUEUE = 32
/** Default idle time before an unused worker exits, in milliseconds. */
const DEFAULT_IDLE_TIMEOUT_MS = 30_000
/** Default per-call timeout, in milliseconds. */
const DEFAULT_TASK_TIMEOUT_MS = 60_000
/** Default old-generation heap limit for each worker, in megabytes. */
const DEFAULT_MAX_OLD_GENERATION_MB = 256
/** Default maximum items in one streamed batch. */
const DEFAULT_STREAM_BATCH_SIZE = 250
/** Number of batches a stream worker may produce before the consumer acknowledges one. */
const STREAM_INITIAL_CREDITS = 2

/** Closed failure taxonomy for worker-pool operations. */
export type WorkerPoolErrorCode =
  | 'WORKER_POOL_ABORTED'
  | 'WORKER_POOL_TIMEOUT'
  | 'WORKER_POOL_QUEUE_FULL'
  | 'WORKER_POOL_WORKER_CRASHED'
  | 'WORKER_POOL_OUT_OF_MEMORY'
  | 'WORKER_POOL_HANDLER_FAILED'
  | 'WORKER_POOL_DISPOSED'
  | 'WORKER_POOL_INVALID_CONFIG'

/** Options describing how a worker-pool failure was raised. */
export interface WorkerPoolErrorOptions extends ErrorOptions {
  /** Whether the worker failed before it imported its entry and became ready. */
  readonly startup?: boolean
  /** Original handler error code, when a handler failure carried one. */
  readonly handlerCode?: string
  /** Original handler error message, when a handler failed. */
  readonly handlerMessage?: string
}

/** Coded failure raised by worker-pool operations. */
export class WorkerPoolError extends HarnessError {
  declare readonly code: WorkerPoolErrorCode
  /** Whether the underlying worker failed during startup. */
  readonly startup: boolean
  /** Original handler code for {@link code} `WORKER_POOL_HANDLER_FAILED`. */
  readonly handlerCode?: string
  /** Original handler message for {@link code} `WORKER_POOL_HANDLER_FAILED`. */
  readonly handlerMessage?: string

  /**
   * @param message - human-readable failure description.
   * @param code - stable machine-routable failure code.
   * @param options - cause and optional startup or handler metadata.
   */
  constructor(message: string, code: WorkerPoolErrorCode, options?: WorkerPoolErrorOptions) {
    super(message, code, options)
    this.name = 'WorkerPoolError'
    this.startup = options?.startup ?? false
    if (options?.handlerCode !== undefined) this.handlerCode = options.handlerCode
    if (options?.handlerMessage !== undefined) this.handlerMessage = options.handlerMessage
  }
}

/** Process-wide worker-pool limits and defaults configured on the service. */
export interface Config {
  /** Maximum total workers reserved by every live pool. Defaults to 8. */
  maxWorkers?: number
  /** Default worker count for a pool that omits `size`. Defaults to 1. */
  defaultPoolSize?: number
  /** Default pending-call limit for a pool that omits `maxQueue`. Defaults to 32. */
  defaultMaxQueue?: number
  /** Default idle timeout for a pool, in milliseconds. Defaults to 30000. */
  defaultIdleTimeoutMs?: number
  /** Default per-call timeout, in milliseconds. Defaults to 60000. */
  defaultTaskTimeoutMs?: number
  /** Default old-generation heap limit per worker, in megabytes. Defaults to 256. */
  maxOldGenerationSizeMb?: number
}

interface ResolvedConfig {
  readonly maxWorkers: number
  readonly defaultPoolSize: number
  readonly defaultMaxQueue: number
  readonly defaultIdleTimeoutMs: number
  readonly defaultTaskTimeoutMs: number
  readonly maxOldGenerationSizeMb: number
}

/** Memory limits applied to each worker. */
export interface WorkerResourceLimits {
  /** Maximum old-generation heap size in megabytes. */
  readonly maxOldGenerationSizeMb?: number
  /** Maximum young-generation heap size in megabytes. */
  readonly maxYoungGenerationSizeMb?: number
  /** Maximum code range size in megabytes. */
  readonly codeRangeSizeMb?: number
  /** Maximum stack size in megabytes. */
  readonly stackSizeMb?: number
}

/** Options for one named pool created by a plugin. */
export interface WorkerPoolOptions {
  /** Stable pool name used in diagnostics. */
  readonly name: string
  /** File URL or path of the plugin's ESM worker module exporting named handlers. */
  readonly entry: string | URL
  /** Maximum workers this pool starts at once. Defaults to the configured pool size. */
  readonly size?: number
  /** Maximum calls waiting in the queue. Defaults to 32. */
  readonly maxQueue?: number
  /** Milliseconds an unused worker stays alive. Defaults to 30000. */
  readonly idleTimeoutMs?: number
  /** Default per-call timeout in milliseconds. Defaults to 60000. */
  readonly taskTimeoutMs?: number
  /** Memory limits for each worker; omitted fields use the service default. */
  readonly resourceLimits?: WorkerResourceLimits
}

/** Per-call options for one result-returning worker call. */
export interface WorkerRunOptions {
  /** Cancels a queued or running call; running cancellation terminates and replaces the worker. */
  readonly signal?: AbortSignal
  /** Transferable values contained in `input`, moved to the worker instead of cloned. */
  readonly transfer?: readonly NodeTransferable[]
  /** Overrides the pool's per-call timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Serializes calls sharing this key and blocks later calls behind them. */
  readonly key?: string
}

/** Per-call options for one streamed worker call. */
export interface WorkerStreamOptions {
  /** Cancels a queued or running stream; running cancellation terminates and replaces the worker. */
  readonly signal?: AbortSignal
  /** Maximum items per delivered batch. Defaults to 250. */
  readonly batchSize?: number
  /** Overrides the pool's per-call timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Serializes calls sharing this key and blocks later calls behind them. */
  readonly key?: string
}

/** Snapshot of one pool's runtime counters. */
export interface WorkerPoolStats {
  /** Live workers in this pool. */
  readonly workers: number
  /** Workers currently running a call. */
  readonly busy: number
  /** Calls waiting in the queue. */
  readonly queued: number
  /** Calls currently running. */
  readonly running: number
}

/** Public handle to one named pool of worker threads. */
export interface WorkerPool {
  /** Stable pool name. */
  readonly name: string
  /** Maximum workers this pool may start at once. */
  readonly size: number
  /** Runtime counters for this pool. */
  readonly stats: WorkerPoolStats
  /**
   * Run one exported handler on a worker and return its result.
   * @param handler - named export of the pool's worker module.
   * @param input - structured-clonable input.
   * @param options - cancellation, transfer list, timeout, and ordering key.
   * @returns the handler's result.
   */
  run<Output = unknown>(handler: string, input: unknown, options?: WorkerRunOptions): Promise<Output>
  /**
   * Run one exported iterable handler on a worker and yield bounded batches.
   * @param handler - named export returning an iterable or async iterable.
   * @param input - structured-clonable input.
   * @param options - cancellation, batch size, timeout, and ordering key.
   * @returns an async iterable of batches no larger than the requested size.
   */
  stream<Item = unknown>(handler: string, input: unknown, options?: WorkerStreamOptions): AsyncIterable<readonly Item[]>
  /** Terminate this pool's workers and reject pending calls with a disposed error. */
  dispose(): Promise<void>
}

/**
 * Validate positive safe integer configuration.
 * @param name - field name for diagnostics.
 * @param value - candidate value.
 * @returns validated value.
 */
function assertPositiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkerPoolError(`worker-pool: ${name} must be a positive safe integer`, 'WORKER_POOL_INVALID_CONFIG')
  }
  return value
}

/**
 * Validate non-negative safe integer configuration.
 * @param name - field name for diagnostics.
 * @param value - candidate value.
 * @returns validated value.
 */
function assertNonNegativeInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new WorkerPoolError(`worker-pool: ${name} must be a non-negative safe integer`, 'WORKER_POOL_INVALID_CONFIG')
  }
  return value
}

/**
 * Resolve service configuration defaults and reject invalid values.
 * @param config - raw service configuration.
 * @returns validated settings.
 */
function resolveConfig(config: Config): ResolvedConfig {
  return {
    maxWorkers: assertPositiveInteger('maxWorkers', config.maxWorkers ?? DEFAULT_MAX_WORKERS),
    defaultPoolSize: assertPositiveInteger('defaultPoolSize', config.defaultPoolSize ?? DEFAULT_POOL_SIZE),
    defaultMaxQueue: assertNonNegativeInteger('defaultMaxQueue', config.defaultMaxQueue ?? DEFAULT_MAX_QUEUE),
    defaultIdleTimeoutMs: assertPositiveInteger('defaultIdleTimeoutMs', config.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS),
    defaultTaskTimeoutMs: assertPositiveInteger('defaultTaskTimeoutMs', config.defaultTaskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS),
    maxOldGenerationSizeMb: assertPositiveInteger('maxOldGenerationSizeMb', config.maxOldGenerationSizeMb ?? DEFAULT_MAX_OLD_GENERATION_MB),
  }
}

interface ResolvedPoolOptions {
  readonly name: string
  readonly entry: URL
  readonly size: number
  readonly maxQueue: number
  readonly idleTimeoutMs: number
  readonly taskTimeoutMs: number
  readonly resourceLimits: ResourceLimits
}

/**
 * Resolve one pool's options against service limits.
 * @param settings - validated service settings.
 * @param options - caller-provided pool options.
 * @returns validated pool options.
 */
function resolvePoolOptions(settings: ResolvedConfig, options: WorkerPoolOptions): ResolvedPoolOptions {
  if (typeof options.name !== 'string' || options.name.trim().length === 0) {
    throw new WorkerPoolError('worker-pool: pool name must not be blank', 'WORKER_POOL_INVALID_CONFIG')
  }
  const raw = options.entry instanceof URL
    ? options.entry
    : /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(options.entry)
      ? new URL(options.entry)
      : pathToFileURL(resolve(options.entry))
  if (raw.protocol !== 'file:') {
    throw new WorkerPoolError('worker-pool: worker entry must be a file URL or path', 'WORKER_POOL_INVALID_CONFIG')
  }
  const size = assertPositiveInteger('size', options.size ?? settings.defaultPoolSize)
  if (size > settings.maxWorkers) {
    throw new WorkerPoolError(
      `worker-pool: pool "${options.name}" requests ${String(size)} workers above the ceiling ${String(settings.maxWorkers)}`,
      'WORKER_POOL_INVALID_CONFIG',
    )
  }
  const limits = options.resourceLimits ?? {}
  const resourceLimits: ResourceLimits = {
    maxOldGenerationSizeMb: assertPositiveInteger(
      'resourceLimits.maxOldGenerationSizeMb',
      limits.maxOldGenerationSizeMb ?? settings.maxOldGenerationSizeMb,
    ),
    ...limits.maxYoungGenerationSizeMb === undefined ? {} : {
      maxYoungGenerationSizeMb: assertPositiveInteger('resourceLimits.maxYoungGenerationSizeMb', limits.maxYoungGenerationSizeMb),
    },
    ...limits.codeRangeSizeMb === undefined ? {} : {
      codeRangeSizeMb: assertPositiveInteger('resourceLimits.codeRangeSizeMb', limits.codeRangeSizeMb),
    },
    ...limits.stackSizeMb === undefined ? {} : {
      stackSizeMb: assertPositiveInteger('resourceLimits.stackSizeMb', limits.stackSizeMb),
    },
  }
  return {
    name: options.name,
    entry: raw,
    size,
    maxQueue: assertNonNegativeInteger('maxQueue', options.maxQueue ?? settings.defaultMaxQueue),
    idleTimeoutMs: assertPositiveInteger('idleTimeoutMs', options.idleTimeoutMs ?? settings.defaultIdleTimeoutMs),
    taskTimeoutMs: assertPositiveInteger('taskTimeoutMs', options.taskTimeoutMs ?? settings.defaultTaskTimeoutMs),
    resourceLimits,
  }
}

/**
 * Build the worker bootstrap module that imports a plugin's own worker entry
 * and dispatches named handlers with result and credit-bounded stream replies.
 * @param entry - file URL of the plugin's worker module.
 * @returns a data URL for the worker shim.
 */
function workerShim(entry: URL): URL {
  const sourceEntry = /\.(?:ts|mts|cts)$/.test(entry.pathname)
  const lines = [
    "import { parentPort } from 'node:worker_threads';",
    ...sourceEntry ? [
      `import { register as registerEsm } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))};`,
      `import { register as registerCjs } from ${JSON.stringify(import.meta.resolve('tsx/cjs/api'))};`,
      'registerCjs();',
      'registerEsm();',
    ] : [],
    `const module = await import(${JSON.stringify(entry.href)});`,
    'const handlers = module && typeof module.default === "object" && module.default !== null && Object.keys(module).length <= 1 ? module.default : module;',
    'const port = parentPort;',
    'if (!port) throw new Error("worker pool entry requires a parent port");',
    'function serialize(error) {',
    '  if (error instanceof Error) {',
    '    return { name: error.name, message: error.message, ...(typeof error.code === "string" ? { code: error.code } : {}), ...(error.stack === undefined ? {} : { stack: error.stack }) };',
    '  }',
    '  return { name: "Error", message: String(error) };',
    '}',
    'const streams = new Map();',
    'function openCredit(id) {',
    `  const state = { credit: ${String(STREAM_INITIAL_CREDITS)}, waiter: undefined };`,
    '  streams.set(id, state);',
    '  return state;',
    '}',
    'async function waitCredit(state) {',
    '  if (state.credit > 0) { state.credit -= 1; return; }',
    '  await new Promise(resolve => { state.waiter = resolve; });',
    '}',
    'function grantCredit(id, count) {',
    '  const state = streams.get(id);',
    '  if (state === undefined) return;',
    '  state.credit += count;',
    '  if (state.credit > 0 && state.waiter !== undefined) {',
    '    state.credit -= 1;',
    '    const resolve = state.waiter;',
    '    state.waiter = undefined;',
    '    resolve();',
    '  }',
    '}',
    'async function run(message) {',
    '  try {',
    '    const handler = handlers[message.handler];',
    '    if (typeof handler !== "function") throw new Error("worker handler \\"" + message.handler + "\\" is not exported as a function");',
    '    const value = await handler(message.input);',
    '    port.postMessage({ type: "result", id: message.id, value });',
    '  } catch (error) {',
    '    port.postMessage({ type: "error", id: message.id, error: serialize(error) });',
    '  }',
    '}',
    'async function stream(message) {',
    '  try {',
    '    const handler = handlers[message.handler];',
    '    if (typeof handler !== "function") throw new Error("worker handler \\"" + message.handler + "\\" is not exported as a function");',
    '    const result = await handler(message.input);',
    '    const iterator = result && typeof result[Symbol.asyncIterator] === "function" ? result[Symbol.asyncIterator]() : result && typeof result[Symbol.iterator] === "function" ? result[Symbol.iterator]() : undefined;',
    '    if (iterator === undefined) throw new Error("worker stream handler \\"" + message.handler + "\\" did not return an iterable");',
    '    let done = false;',
    '    const state = openCredit(message.id);',
    '    while (!done) {',
    '      await waitCredit(state);',
    '      const items = [];',
    '      while (items.length < message.batchSize) {',
    '        const next = await iterator.next();',
    '        if (next.done) { done = true; break; }',
    '        items.push(next.value);',
    '      }',
    '      if (items.length > 0) port.postMessage({ type: "batch", id: message.id, items });',
    '    }',
    '    port.postMessage({ type: "done", id: message.id });',
    '  } catch (error) {',
    '    port.postMessage({ type: "error", id: message.id, error: serialize(error) });',
    '  } finally {',
    '    streams.delete(message.id);',
    '  }',
    '}',
    'port.on("message", (message) => {',
    '  if (message && message.type === "credit") { grantCredit(message.id, message.count); return; }',
    '  if (message && message.type === "run") { void run(message); return; }',
    '  if (message && message.type === "stream") { void stream(message); return; }',
    '});',
    'port.postMessage({ type: "ready" });',
  ]
  return new URL(`data:text/javascript,${encodeURIComponent(lines.join('\n'))}`)
}

interface WorkerMessageError {
  readonly name?: unknown
  readonly message?: unknown
  readonly code?: unknown
  readonly stack?: unknown
}

interface WorkerTicket {
  readonly id: number
  readonly worker: Worker
  ready: boolean
  active: CallBase | undefined
  idleTimer: NodeJS.Timeout | undefined
  intentional: boolean
  failed: boolean
}

interface CallCommon {
  readonly id: number
  readonly handler: string
  readonly input: unknown
  readonly transfer: readonly NodeTransferable[] | undefined
  readonly key: string | undefined
  readonly timeoutMs: number
  readonly signal: AbortSignal | undefined
  readonly batchSize: number
  state: 'queued' | 'running' | 'settled'
  settled: boolean
  ticket: WorkerTicket | undefined
  timer: NodeJS.Timeout | undefined
  abortListener: (() => void) | undefined
  workerDone: boolean
  onError(error: WorkerPoolError): void
}

interface RunCall extends CallCommon {
  readonly kind: 'run'
  onResult(value: unknown): void
}

interface StreamCall extends CallCommon {
  readonly kind: 'stream'
  onBatch(items: readonly unknown[]): void
  onDone(): void
}

type CallBase = RunCall | StreamCall

class StreamQueue {
  private readonly items: unknown[][] = []
  private terminal: 'done' | 'error' | undefined
  private error: Error | undefined
  private readonly waiters: Array<{
    resolve(result: IteratorResult<readonly unknown[]>): void
    reject(error: Error): void
  }> = []

  pushBatch(items: readonly unknown[]): void {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter.resolve({ value: items, done: false })
    else this.items.push([...items])
  }

  end(): void {
    this.terminal = 'done'
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true })
  }

  /** End the stream for the consumer and drop every buffered batch. */
  close(): void {
    this.items.length = 0
    this.terminal = 'done'
    this.error = undefined
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true })
  }

  fail(error: Error): void {
    if (this.terminal !== undefined) return
    this.terminal = 'error'
    this.error = error
    this.items.length = 0
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }

  next(): Promise<IteratorResult<readonly unknown[]>> {
    const item = this.items.shift()
    if (item !== undefined) return Promise.resolve({ value: item, done: false })
    if (this.error !== undefined) return Promise.reject(this.error)
    if (this.terminal === 'done') return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }
}

class PoolHandle implements WorkerPool {
  readonly name: string
  readonly size: number
  private readonly options: ResolvedPoolOptions
  private readonly release: () => void
  private readonly workers: WorkerTicket[] = []
  private readonly queue: CallBase[] = []
  private readonly runningKeys = new Set<string>()
  private readonly runningCalls = new Set<CallBase>()
  private nextCallId = 1
  private nextWorkerId = 1
  private disposed = false
  private disposePromise: Promise<void> | undefined

  constructor(
    options: ResolvedPoolOptions,
    release: () => void,
  ) {
    this.options = options
    this.name = options.name
    this.size = options.size
    this.release = release
  }

  get stats(): WorkerPoolStats {
    let busy = 0
    for (const worker of this.workers) if (worker.active !== undefined) busy += 1
    return {
      workers: this.workers.length,
      busy,
      queued: this.queue.length,
      running: this.runningCalls.size,
    }
  }

  run<Output = unknown>(handler: string, input: unknown, options: WorkerRunOptions = {}): Promise<Output> {
    assertHandler(handler)
    const timeoutMs = assertPositiveInteger('timeoutMs', options.timeoutMs ?? this.options.taskTimeoutMs)
    return new Promise<Output>((resolvePromise, rejectPromise) => {
      const call: RunCall = {
        id: this.nextCallId++,
        kind: 'run',
        handler,
        input,
        transfer: options.transfer === undefined ? undefined : [...options.transfer],
        key: options.key,
        timeoutMs,
        signal: options.signal,
        batchSize: 0,
        state: 'queued',
        settled: false,
        ticket: undefined,
        timer: undefined,
        abortListener: undefined,
        workerDone: false,
        onResult: (value) => { resolvePromise(value as Output) },
        onError: (error) => { rejectPromise(error) },
      }
      this.submit(call)
    })
  }

  stream<Item = unknown>(handler: string, input: unknown, options: WorkerStreamOptions = {}): AsyncIterable<readonly Item[]> {
    assertHandler(handler)
    const timeoutMs = assertPositiveInteger('timeoutMs', options.timeoutMs ?? this.options.taskTimeoutMs)
    const batchSize = assertPositiveInteger('batchSize', options.batchSize ?? DEFAULT_STREAM_BATCH_SIZE)
    const queue = new StreamQueue()
    const call: StreamCall = {
      id: this.nextCallId++,
      kind: 'stream',
      handler,
      input,
      transfer: undefined,
      key: options.key,
      timeoutMs,
      signal: options.signal,
      batchSize,
      state: 'queued',
      settled: false,
      ticket: undefined,
      timer: undefined,
      abortListener: undefined,
      workerDone: false,
      onBatch: (items) => { queue.pushBatch(items) },
      onError: (error) => { queue.fail(error) },
      onDone: () => { queue.end() },
    }
    this.submit(call)
    const iterator: AsyncIterableIterator<readonly Item[]> = {
      next: async (): Promise<IteratorResult<readonly Item[]>> => {
        const result = await queue.next()
        if (result.done) return { value: undefined, done: true }
        if (!call.settled && !call.workerDone && call.ticket !== undefined) {
          call.ticket.worker.postMessage({ type: 'credit', id: call.id, count: 1 })
        }
        return { value: result.value as readonly Item[], done: false }
      },
      return: (): Promise<IteratorResult<readonly Item[]>> => {
        queue.close()
        this.cancelStream(call)
        return Promise.resolve({ value: undefined, done: true })
      },
      [Symbol.asyncIterator](): AsyncIterableIterator<readonly Item[]> {
        return this
      },
    }
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<readonly Item[]> => iterator,
    }
  }

  async dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposed = true
    const workers = [...this.workers]
    this.workers.length = 0
    const pending = [...this.queue]
    this.queue.length = 0
    const running = [...this.runningCalls]
    this.runningCalls.clear()
    this.release()
    for (const call of pending) this.failQueued(call, disposedError(this.name))
    for (const call of running) this.failRunning(call, disposedError(this.name))
    this.disposePromise = (async () => {
      await Promise.all(workers.map(async (ticket) => {
        ticket.intentional = true
        clearIdle(ticket)
        await ticket.worker.terminate().catch(() => undefined)
      }))
    })()
    return this.disposePromise
  }

  private submit(call: CallBase): void {
    if (this.disposed) {
      this.failQueued(call, disposedError(this.name))
      return
    }
    if (this.queue.length >= this.options.maxQueue) {
      this.failQueued(call, new WorkerPoolError(`worker-pool "${this.name}": queue is full`, 'WORKER_POOL_QUEUE_FULL'))
      return
    }
    if (call.signal?.aborted === true) {
      this.failQueued(call, abortError(call.signal))
      return
    }
    if (call.signal !== undefined) {
      const listener = (): void => {
        if (call.state === 'queued') {
          this.queue.splice(this.queue.indexOf(call), 1)
          this.failQueued(call, abortError(call.signal as AbortSignal))
          this.pump()
          return
        }
        this.failRunning(call, abortError(call.signal as AbortSignal), true)
      }
      call.abortListener = listener
      call.signal.addEventListener('abort', listener, { once: true })
    }
    this.queue.push(call)
    this.pump()
  }

  private cancelStream(call: CallBase): void {
    if (call.settled) return
    if (call.state === 'queued') {
      this.queue.splice(this.queue.indexOf(call), 1)
      call.settled = true
      call.state = 'settled'
      if (call.signal !== undefined && call.abortListener !== undefined) {
        call.signal.removeEventListener('abort', call.abortListener)
      }
      call.abortListener = undefined
      this.pump()
      return
    }
    this.failRunning(call, disposedError(this.name), true)
  }

  private pump(): void {
    if (this.disposed) return
    while (this.queue.length > 0) {
      const call = this.queue[0] as CallBase
      if (call.key !== undefined && this.runningKeys.has(call.key)) return
      let ticket = this.idleWorker()
      if (ticket === undefined) {
        if (this.workers.length >= this.size) return
        ticket = this.spawnWorker()
      }
      this.queue.shift()
      this.startCall(call, ticket)
    }
  }

  private idleWorker(): WorkerTicket | undefined {
    for (const worker of this.workers) {
      if (worker.active === undefined && !worker.failed) return worker
    }
    return undefined
  }

  private spawnWorker(): WorkerTicket {
    const shim = workerShim(this.options.entry)
    const worker = new Worker(shim, {
      resourceLimits: this.options.resourceLimits,
      execArgv: [],
    })
    const ticket: WorkerTicket = {
      id: this.nextWorkerId++,
      worker,
      ready: false,
      active: undefined,
      idleTimer: undefined,
      intentional: false,
      failed: false,
    }
    this.workers.push(ticket)
    worker.on('message', (value: unknown) => { this.onMessage(ticket, value) })
    worker.on('error', (error: Error) => { this.onWorkerFailure(ticket, error) })
    worker.on('exit', (code: number) => { this.onWorkerExit(ticket, code) })
    return ticket
  }

  private startCall(call: CallBase, ticket: WorkerTicket): void {
    clearIdle(ticket)
    call.state = 'running'
    call.ticket = ticket
    ticket.active = call
    this.runningCalls.add(call)
    if (call.key !== undefined) this.runningKeys.add(call.key)
    call.timer = setTimeout(() => {
      this.failRunning(
        call,
        new WorkerPoolError(`worker-pool "${this.name}": call to "${call.handler}" timed out after ${String(call.timeoutMs)} ms`, 'WORKER_POOL_TIMEOUT'),
        true,
      )
    }, call.timeoutMs)
    call.timer.unref()
    try {
      if (call.kind === 'run') {
        ticket.worker.postMessage(
          { type: 'run', id: call.id, handler: call.handler, input: call.input },
          call.transfer ?? [],
        )
      } else {
        ticket.worker.postMessage(
          { type: 'stream', id: call.id, handler: call.handler, input: call.input, batchSize: call.batchSize },
        )
      }
    } catch (error: unknown) {
      this.failRunning(call, new WorkerPoolError(
        `worker-pool "${this.name}": cannot send call to "${call.handler}": ${errorMessage(error)}`,
        'WORKER_POOL_HANDLER_FAILED',
        { cause: error, handlerMessage: errorMessage(error) },
      ))
    }
  }

  private onMessage(ticket: WorkerTicket, value: unknown): void {
    if (typeof value !== 'object' || value === null) {
      this.failProtocol(ticket)
      return
    }
    const message = value as Record<string, unknown>
    const type = message['type']
    ticket.ready = true
    if (type === 'ready') return
    const call = ticket.active
    if (call === undefined) {
      if (type === 'batch' || type === 'result' || type === 'done' || type === 'error') return
      this.failProtocol(ticket)
      return
    }
    if (message['id'] !== call.id) {
      this.failProtocol(ticket)
      return
    }
    switch (type) {
      case 'result':
        if (call.kind !== 'run') { this.failProtocol(ticket); return }
        this.completeCall(call, ticket, () => { call.onResult(message['value']) })
        return
      case 'batch': {
        const items = message['items']
        if (call.kind !== 'stream' || !Array.isArray(items)) { this.failProtocol(ticket); return }
        call.onBatch(items)
        return
      }
      case 'done':
        if (call.kind !== 'stream') { this.failProtocol(ticket); return }
        call.workerDone = true
        call.onDone()
        this.completeCall(call, ticket, () => {})
        return
      case 'error': {
        const error = handlerError(call.handler, message['error'])
        this.completeCall(call, ticket, () => { call.onError(error) })
        return
      }
      default:
        this.failProtocol(ticket)
    }
  }

  private completeCall(call: CallBase, ticket: WorkerTicket, settle: () => void): void {
    ticket.active = undefined
    call.ticket = undefined
    this.releaseCall(call)
    settle()
    this.scheduleIdle(ticket)
    this.pump()
  }

  /** Mark a call settled and drop its timer, abort listener, key reservation, and running entry. */
  private releaseCall(call: CallBase): void {
    call.settled = true
    call.state = 'settled'
    clearTimeout(call.timer)
    call.timer = undefined
    if (call.signal !== undefined && call.abortListener !== undefined) {
      call.signal.removeEventListener('abort', call.abortListener)
    }
    call.abortListener = undefined
    if (call.key !== undefined) this.runningKeys.delete(call.key)
    this.runningCalls.delete(call)
  }

  private failQueued(call: CallBase, error: WorkerPoolError): void {
    call.settled = true
    call.state = 'settled'
    if (call.signal !== undefined && call.abortListener !== undefined) {
      call.signal.removeEventListener('abort', call.abortListener)
    }
    call.abortListener = undefined
    call.onError(error)
  }

  private failRunning(call: CallBase, error: WorkerPoolError, terminate = false): void {
    const ticket = call.ticket as WorkerTicket
    this.releaseCall(call)
    ticket.active = undefined
    call.ticket = undefined
    if (terminate || ticket.failed) this.removeWorker(ticket, true)
    else this.scheduleIdle(ticket)
    call.onError(error)
    this.pump()
  }

  private failProtocol(ticket: WorkerTicket): void {
    const error = new WorkerPoolError(
      `worker-pool "${this.name}": worker returned an invalid response`,
      'WORKER_POOL_WORKER_CRASHED',
      { startup: !ticket.ready },
    )
    this.failWorker(ticket, error)
  }

  private onWorkerFailure(ticket: WorkerTicket, error: Error): void {
    const oom = isOutOfMemory(error)
    const wrapped = new WorkerPoolError(
      `worker-pool "${this.name}": worker ${oom ? 'ran out of memory' : 'failed'}: ${error.message}`,
      oom ? 'WORKER_POOL_OUT_OF_MEMORY' : 'WORKER_POOL_WORKER_CRASHED',
      { cause: error, startup: !ticket.ready },
    )
    this.failWorker(ticket, wrapped)
  }

  private onWorkerExit(ticket: WorkerTicket, code: number): void {
    if (ticket.failed) return
    if (ticket.intentional) {
      this.removeWorker(ticket, false)
      return
    }
    const error = new WorkerPoolError(
      `worker-pool "${this.name}": worker exited unexpectedly with code ${String(code)}`,
      'WORKER_POOL_WORKER_CRASHED',
      { startup: !ticket.ready },
    )
    this.failWorker(ticket, error)
  }

  private failWorker(ticket: WorkerTicket, error: WorkerPoolError): void {
    ticket.failed = true
    const call = ticket.active
    ticket.active = undefined
    if (call !== undefined) call.ticket = undefined
    this.removeWorker(ticket, true)
    if (call !== undefined) {
      this.releaseCall(call)
      call.onError(error)
    }
    this.pump()
  }

  private removeWorker(ticket: WorkerTicket, terminate: boolean): void {
    clearIdle(ticket)
    const index = this.workers.indexOf(ticket)
    if (index >= 0) this.workers.splice(index, 1)
    if (terminate) {
      ticket.intentional = true
      void ticket.worker.terminate().catch(() => undefined)
    }
  }

  private scheduleIdle(ticket: WorkerTicket): void {
    if (ticket.failed || this.disposed) return
    clearIdle(ticket)
    ticket.idleTimer = setTimeout(() => {
      ticket.idleTimer = undefined
      this.removeWorker(ticket, true)
    }, this.options.idleTimeoutMs)
    ticket.idleTimer.unref()
  }
}

/** Coded worker-pool service registering `ctx.workerPool`. */
export class WorkerPoolService extends Service {
  static Config: z<Config> = z.object({
    maxWorkers: z.natural().min(1).default(DEFAULT_MAX_WORKERS),
    defaultPoolSize: z.natural().min(1).default(DEFAULT_POOL_SIZE),
    defaultMaxQueue: z.natural().default(DEFAULT_MAX_QUEUE),
    defaultIdleTimeoutMs: z.natural().min(1).default(DEFAULT_IDLE_TIMEOUT_MS),
    defaultTaskTimeoutMs: z.natural().min(1).default(DEFAULT_TASK_TIMEOUT_MS),
    maxOldGenerationSizeMb: z.natural().min(1).default(DEFAULT_MAX_OLD_GENERATION_MB),
  })

  private readonly settings: ResolvedConfig
  private readonly pools = new Set<PoolHandle>()
  private reservedWorkers = 0

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'workerPool')
    this.settings = resolveConfig(config)
    ctx.effect(() => async () => {
      await Promise.all([...this.pools].map(pool => pool.dispose()))
    }, 'workerPool.service')
  }

  /**
   * Create a named pool owned by the calling context.
   * @param options - worker module, size, queue, timeouts, and resource limits.
   * @returns the named pool handle; its workers stop when the calling context disposes.
   */
  pool(options: WorkerPoolOptions): WorkerPool {
    const resolved = resolvePoolOptions(this.settings, options)
    if (this.reservedWorkers + resolved.size > this.settings.maxWorkers) {
      throw new WorkerPoolError(
        `worker-pool: pool "${resolved.name}" exceeds the global worker ceiling ${String(this.settings.maxWorkers)}`,
        'WORKER_POOL_INVALID_CONFIG',
      )
    }
    this.reservedWorkers += resolved.size
    const release = (): void => {
      this.reservedWorkers -= resolved.size
      this.pools.delete(handle)
    }
    const handle = new PoolHandle(resolved, release)
    this.pools.add(handle)
    this.ctx.effect(() => async () => { await handle.dispose() }, 'workerPool.pool()')
    return handle
  }
}

/**
 * Validate a handler name at the host boundary.
 * @param handler - named export requested by the caller.
 */
function assertHandler(handler: string): void {
  if (typeof handler !== 'string' || handler.length === 0) {
    throw new WorkerPoolError('worker-pool: handler name must not be blank', 'WORKER_POOL_INVALID_CONFIG')
  }
}

function clearIdle(ticket: WorkerTicket): void {
  if (ticket.idleTimer !== undefined) {
    clearTimeout(ticket.idleTimer)
    ticket.idleTimer = undefined
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isOutOfMemory(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ERR_WORKER_OUT_OF_MEMORY' || /out of memory|allocation failed/i.test(error.message)
}

function abortError(signal: AbortSignal): WorkerPoolError {
  const reason: unknown = signal.reason
  const detail = reason instanceof Error ? reason.message : reason === undefined ? '' : typeof reason === 'string' ? reason : JSON.stringify(reason)
  return new WorkerPoolError(
    detail === '' ? 'worker call aborted' : `worker call aborted: ${detail}`,
    'WORKER_POOL_ABORTED',
    reason === undefined ? {} : { cause: reason },
  )
}

function disposedError(poolName: string): WorkerPoolError {
  return new WorkerPoolError(`worker-pool "${poolName}" is disposed`, 'WORKER_POOL_DISPOSED')
}

function handlerError(handler: string, value: unknown): WorkerPoolError {
  const payload: WorkerMessageError = typeof value === 'object' && value !== null
    ? value
    : {}
  const name = typeof payload.name === 'string' ? payload.name : 'Error'
  const message = typeof payload.message === 'string' ? payload.message : 'worker handler failed'
  const code = typeof payload.code === 'string' ? payload.code : undefined
  const cause = new Error(message)
  cause.name = name
  if (code !== undefined) (cause as NodeJS.ErrnoException).code = code
  if (typeof payload.stack === 'string') cause.stack = payload.stack
  return new WorkerPoolError(
    `worker handler "${handler}" failed: ${message}`,
    'WORKER_POOL_HANDLER_FAILED',
    {
      cause,
      handlerMessage: message,
      ...code === undefined ? {} : { handlerCode: code },
    },
  )
}

export default WorkerPoolService
