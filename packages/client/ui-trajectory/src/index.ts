/** Trajectory Host inspector retaining tool values only for live Session instances. */
import { addAbortListener } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tool-executor-ptc'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionToolResultRequest, SessionToolResultValue } from './types.ts'

export type { SessionToolResultRequest, SessionToolResultValue } from './types.ts'

interface RetainedResult {
  readonly session: Session
  key: ToolCallId | number
  readonly bytes: number
}

interface LiveResults {
  readonly values: Map<ToolCallId | number, JsonValue>
  readonly sizes: Map<ToolCallId | number, number>
  readonly retained: Map<ToolCallId | number, RetainedResult>
  readonly listeners: Set<(seq?: number) => void>
  bytes: number
}

function emptyResults(): LiveResults {
  return { values: new Map(), sizes: new Map(), retained: new Map(), listeners: new Set(), bytes: 0 }
}

/** Retained result bounds for each live Session and globally. */
export interface Config {
  /** Maximum retained results per Session, including values awaiting a result event. */
  maxResultsPerSession: number
  /** Maximum UTF-8 JSON bytes retained per Session. */
  maxBytesPerSession: number
  /** Maximum UTF-8 JSON bytes retained across all Sessions. */
  maxBytesTotal: number
}

function jsonBytes(value: JsonValue): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/** Read-only Remote inspection of tool values produced in this Session lifetime. */
export default class SessionToolResults extends TypertRemoteService {
  static inject = ['sessions', 'typert']
  static Config: z<Partial<Config>, Config> = z.object({
    maxResultsPerSession: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(1000),
    maxBytesPerSession: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(8 * 1024 * 1024),
    maxBytesTotal: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(48 * 1024 * 1024),
  })
  private readonly results = new Map<Session, LiveResults>()
  private readonly globalOrder = new Set<RetainedResult>()
  private totalBytes = 0
  private readonly lifetime = new AbortController()

  /**
   * @param ctx - Owner of the live Session registry and tool result notifications.
   * @param config - Validated count and byte retention limits.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'sessionToolResults', { namespace: 'toolResults' })
    ctx.on('tools/result', (exec, result) => {
      const session = exec.agent?.session
      if (result.isError || session === undefined || ctx.sessions.get(session.id) !== session) return
      const bytes = jsonBytes(result.value)
      if (bytes > config.maxBytesPerSession || bytes > config.maxBytesTotal) return
      const state = this.forSession(session)
      const retained: RetainedResult = { session, key: exec.callId, bytes }
      state.values.set(exec.callId, result.value)
      state.sizes.set(exec.callId, bytes)
      state.retained.set(exec.callId, retained)
      state.bytes += bytes
      this.globalOrder.add(retained)
      this.totalBytes += bytes
      this.evictSession(state)
      this.evictGlobal()
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      const callId = event.type === 'tool/result' ? event.data.message.toolCallId
        : event.type === 'tool/ptc-dispatch' ? event.data.subCallId : undefined
      if (callId === undefined) return
      const state = this.results.get(session)
      const value = state?.values.get(callId)
      if (state === undefined || value === undefined) return
      const retained = state.retained.get(callId)
      const bytes = state.sizes.get(callId)
      /* v8 ignore next -- a committed value always carries its retained entry and byte size. */
      if (retained === undefined || bytes === undefined) return
      state.values.delete(callId)
      state.sizes.delete(callId)
      state.retained.delete(callId)
      this.globalOrder.delete(retained)
      const rekeyed: RetainedResult = { session, key: event.seq, bytes }
      state.values.set(event.seq, value)
      state.sizes.set(event.seq, bytes)
      state.retained.set(event.seq, rekeyed)
      this.globalOrder.add(rekeyed)
      for (const listener of state.listeners) listener(event.seq)
    }, { global: true })
    ctx.on('session/disposed', (session) => {
      const state = this.results.get(session)
      if (state === undefined) return
      this.results.delete(session)
      this.releaseState(state)
      for (const listener of state.listeners) listener()
    }, { global: true })
    ctx.effect(() => () => {
      this.lifetime.abort()
      for (const state of this.results.values()) this.releaseState(state)
      this.globalOrder.clear()
      this.totalBytes = 0
      this.results.clear()
    }, 'tool-results: live values and followers')
  }

  private releaseState(state: LiveResults): void {
    for (const retained of state.retained.values()) {
      this.globalOrder.delete(retained)
      this.totalBytes -= retained.bytes
    }
    state.values.clear()
    state.sizes.clear()
    state.retained.clear()
    state.bytes = 0
  }

  private evictEntry(state: LiveResults, key: ToolCallId | number): void {
    const retained = state.retained.get(key)
    /* v8 ignore next -- callers select keys present in the state's retained map. */
    if (retained === undefined) return
    state.values.delete(key)
    state.sizes.delete(key)
    state.retained.delete(key)
    state.bytes -= retained.bytes
    this.globalOrder.delete(retained)
    this.totalBytes -= retained.bytes
    if (typeof key === 'number') for (const listener of state.listeners) listener(key)
  }

  private evictSession(state: LiveResults): void {
    while (state.values.size > this.config.maxResultsPerSession || state.bytes > this.config.maxBytesPerSession) {
      const oldest = state.values.keys().next()
      /* v8 ignore next -- the loop condition proves one retained value exists. */
      if (oldest.done === true) break
      this.evictEntry(state, oldest.value)
    }
  }

  private evictGlobal(): void {
    while (this.totalBytes > this.config.maxBytesTotal) {
      const oldest = this.globalOrder.values().next()
      /* v8 ignore next -- totalBytes tracks entries present in globalOrder. */
      if (oldest.done === true) break
      const state = this.results.get(oldest.value.session)
      /* v8 ignore next -- a retained entry always belongs to a tracked Session. */
      if (state === undefined) break
      this.evictEntry(state, oldest.value.key)
    }
  }

  private forSession(session: Session): LiveResults {
    let state = this.results.get(session)
    if (state === undefined) {
      state = emptyResults()
      this.results.set(session, state)
    }
    return state
  }

  private forRequest(request: SessionToolResultRequest): LiveResults {
    const session = this.ctx.sessions.get(request.sessionId)
    return session === undefined ? emptyResults() : this.forSession(session)
  }

  /**
   * Observe one committed result without loading a Session or reading its history.
   * Values disappear on count eviction or when the exact Session instance leaves
   * the registry. A cold read stays unavailable; opening a new stream observes
   * the current instance. Inspection does not extend a result's retention.
   * @param request - Authorized Session identity and durable result event sequence.
   * @param signal - Remote consumer lifetime.
   * @returns Current availability and changes until cancellation or service disposal.
   */
  @Remote({ mode: 'stream' })
  async *watch(request: SessionToolResultRequest, signal: AbortSignal): AsyncIterable<SessionToolResultValue> {
    const lifetime = AbortSignal.any([signal, this.lifetime.signal])
    if (lifetime.aborted) return
    const state = this.forRequest(request)
    let update = Promise.withResolvers<void>()
    const changed = (seq?: number): void => {
      if (seq === undefined || seq === request.seq) update.resolve()
    }
    state.listeners.add(changed)
    using _cancellation = addAbortListener(lifetime, () => { update.resolve() })
    try {
      while (!lifetime.aborted) {
        const value = state.values.get(request.seq)
        yield value === undefined ? { available: false } : { available: true, value }
        await update.promise
        update = Promise.withResolvers<void>()
      }
    } finally {
      state.listeners.delete(changed)
    }
  }
}
