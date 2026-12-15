/**
 * Continuous local measurement of event-loop delay, heap, resident memory, and
 * major-GC time. The monitor writes at most one warning per slow window to the
 * local log and exposes readings through `ctx.loopHealth`; it opens no network
 * listener and transmits nothing outside the process.
 * @module @deepseek-ai/dsh-loop-health
 */

import * as perfHooks from 'node:perf_hooks'
import { constants as perfConstants, monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

declare module '@deepseek-ai/cordis' {
  interface Context {
    loopHealth: LoopHealthMonitor
  }
}

/** Default event-loop sampling resolution, in milliseconds. */
const DEFAULT_RESOLUTION_MS = 10
/** Default closed-window length, in milliseconds. */
const DEFAULT_WINDOW_MS = 10_000
/** Default number of closed windows retained. */
const DEFAULT_WINDOW_COUNT = 6
/** Default p99 warning threshold, in milliseconds. */
const DEFAULT_WARN_P99_MS = 100

/** Configuration for the event-loop health monitor. */
export interface Config {
  /** Sampling resolution in milliseconds. Positive integer; defaults to 10. */
  resolutionMs?: number
  /** Closed-window length in milliseconds. Positive integer; defaults to 10000. */
  windowMs?: number
  /** Number of closed windows retained in the sliding view. Positive integer; defaults to 6. */
  windowCount?: number
  /** p99 threshold in milliseconds that logs one warning per closed window. Positive finite number; defaults to 100. */
  warnP99Ms?: number
}

interface ResolvedConfig {
  readonly resolutionMs: number
  readonly windowMs: number
  readonly windowCount: number
  readonly warnP99Ms: number
}

/** Event-loop delay, memory, and GC figures for one monitoring window. */
export interface LoopHealthWindow {
  /** Epoch milliseconds when the window opened. */
  readonly startedAt: number
  /** Epoch milliseconds when the window closed, or undefined for the open window. */
  readonly endedAt: number | undefined
  /** Delay samples in the window. */
  readonly count: number
  /** Minimum observed event-loop delay in milliseconds. */
  readonly minMs: number
  /** Mean observed event-loop delay in milliseconds. */
  readonly meanMs: number
  /** 50th percentile event-loop delay in milliseconds. */
  readonly p50Ms: number
  /** 90th percentile event-loop delay in milliseconds. */
  readonly p90Ms: number
  /** 99th percentile event-loop delay in milliseconds. */
  readonly p99Ms: number
  /** Maximum observed event-loop delay in milliseconds. */
  readonly maxMs: number
  /** Heap bytes used when the reading was taken. */
  readonly heapUsedBytes: number
  /** Resident set size in bytes when the reading was taken. */
  readonly rssBytes: number
  /** Summed major-GC duration in milliseconds over the window. */
  readonly majorGcMs: number
}

/** Current sliding view of the event-loop health monitor. */
export interface LoopHealthSnapshot {
  /** The open window, sampled at read time. */
  readonly current: LoopHealthWindow
  /** Retained closed windows, oldest first. */
  readonly windows: readonly LoopHealthWindow[]
}

/**
 * Validate positive integer configuration.
 * @param name - field name for diagnostics.
 * @param value - candidate value.
 * @returns validated value.
 */
function positiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`loop-health: ${name} must be a positive integer`)
  }
  return value
}

/**
 * Resolve and validate monitor configuration.
 * @param config - raw plugin configuration.
 * @returns validated settings.
 */
function resolveConfig(config: Config): ResolvedConfig {
  const resolutionMs = positiveInteger('resolutionMs', config.resolutionMs ?? DEFAULT_RESOLUTION_MS)
  const windowMs = positiveInteger('windowMs', config.windowMs ?? DEFAULT_WINDOW_MS)
  const windowCount = positiveInteger('windowCount', config.windowCount ?? DEFAULT_WINDOW_COUNT)
  const warnP99Ms = config.warnP99Ms ?? DEFAULT_WARN_P99_MS
  if (!Number.isFinite(warnP99Ms) || warnP99Ms <= 0) {
    throw new Error('loop-health: warnP99Ms must be a positive finite number')
  }
  return { resolutionMs, windowMs, windowCount, warnP99Ms }
}

/**
 * Report whether the running platform provides `monitorEventLoopDelay`. Node does; the browser
 * preview Worker's `node:perf_hooks` stand-in only carries the clock.
 * @returns whether the event-loop delay histogram can be created.
 */
function eventLoopDelaySupported(): boolean {
  return typeof (perfHooks as { readonly monitorEventLoopDelay?: unknown }).monitorEventLoopDelay === 'function'
}

interface GcEntryDetail {
  readonly kind?: number
}

/**
 * Measure event-loop delay, memory, and major-GC time in rotating windows.
 *
 * One warning is written to the local log for each closed window whose p99
 * exceeds `warnP99Ms`. Disposing this service stops sampling, clears the
 * timer, and releases the histogram and GC observer. A platform whose
 * `node:perf_hooks` lacks `monitorEventLoopDelay`, such as the browser preview
 * Worker, leaves the service inactive: it logs one info line and `snapshot()`
 * returns `undefined`.
 */
export class LoopHealthMonitor extends Service {
  static Config: z<Config> = z.object({
    resolutionMs: z.natural().min(1).default(DEFAULT_RESOLUTION_MS),
    windowMs: z.natural().min(1).default(DEFAULT_WINDOW_MS),
    windowCount: z.natural().min(1).default(DEFAULT_WINDOW_COUNT),
    warnP99Ms: z.number().default(DEFAULT_WARN_P99_MS),
  })

  private readonly settings: ResolvedConfig
  private readonly histogram: ReturnType<typeof monitorEventLoopDelay> | undefined
  private readonly observer: PerformanceObserver | undefined
  private readonly timer: NodeJS.Timeout | undefined
  private readonly closedWindows: LoopHealthWindow[] = []
  private windowStartedAt: number
  private majorGcMs = 0
  private active = false

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'loopHealth')
    this.settings = resolveConfig(config)
    this.windowStartedAt = Date.now()
    if (!eventLoopDelaySupported()) {
      ctx.logger.info('loop-health: this platform has no event-loop delay monitor; the service stays inactive')
      return
    }
    this.active = true
    this.histogram = monitorEventLoopDelay({ resolution: this.settings.resolutionMs })
    this.histogram.enable()
    this.observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const detail = (entry as PerformanceEntry & { readonly detail?: GcEntryDetail }).detail
        const kind = detail?.kind
        if (kind === perfConstants.NODE_PERFORMANCE_GC_MAJOR) {
          this.majorGcMs += entry.duration
        }
      }
    })
    this.observer.observe({ entryTypes: ['gc'] })
    this.timer = setInterval(() => { this.closeWindow() }, this.settings.windowMs)
    this.timer.unref()
    ctx.effect(() => () => { this.stop() }, 'loopHealth.stop')
  }

  /**
   * Read the current open window and every retained closed window.
   * @returns the sliding view, or undefined after disposal when no window is active.
   */
  snapshot(): LoopHealthSnapshot | undefined {
    if (!this.active) return undefined
    return {
      current: this.readWindow(this.windowStartedAt, undefined),
      windows: [...this.closedWindows],
    }
  }

  private stop(): void {
    if (!this.active) return
    this.active = false
    clearInterval(this.timer)
    this.histogram?.disable()
    this.observer?.disconnect()
    this.closedWindows.length = 0
  }

  private readWindow(startedAt: number, endedAt: number | undefined): LoopHealthWindow {
    const histogram = this.histogram as NonNullable<LoopHealthMonitor['histogram']>
    const count = histogram.count
    const memory = process.memoryUsage()
    const ms = (value: number): number => histogram.count > 0 ? value / 1e6 : 0
    return {
      startedAt,
      endedAt,
      count,
      minMs: ms(histogram.min),
      meanMs: ms(histogram.mean),
      p50Ms: ms(histogram.percentile(50)),
      p90Ms: ms(histogram.percentile(90)),
      p99Ms: ms(histogram.percentile(99)),
      maxMs: ms(histogram.max),
      heapUsedBytes: memory.heapUsed,
      rssBytes: memory.rss,
      majorGcMs: this.majorGcMs,
    }
  }

  private closeWindow(): void {
    if (!this.active) return
    const endedAt = Date.now()
    const window = this.readWindow(this.windowStartedAt, endedAt)
    this.histogram?.reset()
    this.majorGcMs = 0
    this.windowStartedAt = endedAt
    this.closedWindows.push(window)
    while (this.closedWindows.length > this.settings.windowCount) this.closedWindows.shift()
    if (window.p99Ms > this.settings.warnP99Ms) {
      this.ctx.logger.warn(
        `loop-health: event-loop delay p99 ${window.p99Ms.toFixed(1)} ms exceeded ${String(this.settings.warnP99Ms)} ms `
        + `(max ${window.maxMs.toFixed(1)} ms, mean ${window.meanMs.toFixed(1)} ms, samples ${String(window.count)}, `
        + `heap ${String(Math.round(window.heapUsedBytes / 1_048_576))} MiB, rss ${String(Math.round(window.rssBytes / 1_048_576))} MiB, `
        + `majorGC ${window.majorGcMs.toFixed(1)} ms)`,
      )
    }
  }
}

export default LoopHealthMonitor
