import { runInNewContext } from 'node:vm'
import { setFlagsFromString } from 'node:v8'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LoopHealthMonitor, { type LoopHealthSnapshot } from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

async function mount(config: ConstructorParameters<typeof LoopHealthMonitor>[1] = {}): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LoopHealthMonitor, config)
  return ctx
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitForClosedWindow(ctx: Context, count = 1): Promise<LoopHealthSnapshot> {
  const deadline = Date.now() + 2_000
  for (;;) {
    const snapshot = ctx.loopHealth.snapshot()
    if (snapshot !== undefined && snapshot.windows.length >= count) return snapshot
    if (Date.now() > deadline) throw new Error('timed out waiting for a closed loop-health window')
    await delay(5)
  }
}

describe('loop-health monitoring', () => {
  it('exposes event-loop delay percentiles, memory, and major-GC figures', async () => {
    const ctx = await mount({ resolutionMs: 1, windowMs: 60, windowCount: 3 })
    const snapshot = ctx.loopHealth.snapshot()
    expect(snapshot).toBeDefined()
    const current = snapshot?.current
    expect(current?.endedAt).toBeUndefined()
    for (const field of [
      'count', 'minMs', 'meanMs', 'p50Ms', 'p90Ms', 'p99Ms', 'maxMs', 'heapUsedBytes', 'rssBytes', 'majorGcMs',
    ] as const) {
      expect(typeof current?.[field]).toBe('number')
    }
    await delay(260)
    const closed = await waitForClosedWindow(ctx, 3)
    expect(closed.windows.length).toBe(3)
    expect(closed.windows.at(-1)?.endedAt).toEqual(expect.any(Number))
  })

  it('reports a controlled 200 ms loop block as a slow window with one local warning', async () => {
    const ctx = await mount({ resolutionMs: 1, windowMs: 80, windowCount: 4, warnP99Ms: 50 })
    const warn = vi.spyOn(ctx.logger, 'warn')
    await delay(10)
    const started = performance.now()
    while (performance.now() - started < 200) {
      // Deliberately block the main thread.
    }
    const snapshot = await waitForClosedWindow(ctx, 1)
    const slow = snapshot.windows.find(window => window.maxMs >= 190)
    expect(slow).toBeDefined()
    expect(slow?.p99Ms).toBeGreaterThan(50)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('loop-health: event-loop delay p99')
    await delay(120)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('reports a low p99 while the loop is idle', async () => {
    const ctx = await mount({ resolutionMs: 1, windowMs: 80, windowCount: 2, warnP99Ms: 1_000 })
    const snapshot = await waitForClosedWindow(ctx, 1)
    const window = snapshot.windows[0]
    expect(window?.p99Ms).toBeLessThan(50)
  })

  it('stops sampling and releases its histogram when its owner is disposed', async () => {
    const ctx = new Context()
    await ctx.plugin(LoopHealthMonitor, { resolutionMs: 1, windowMs: 30 })
    const monitor = ctx.loopHealth
    expect(monitor.snapshot()).toBeDefined()
    await ctx.fiber.dispose()
    expect(monitor.snapshot()).toBeUndefined()
    const internals = monitor as never as { stop(): void; closeWindow(): void }
    internals.stop()
    internals.closeWindow()
    expect(monitor.snapshot()).toBeUndefined()
  })

  it('accumulates only major-GC durations from performance entries', async () => {
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as (options?: { readonly type?: 'minor' | 'major' }) => void
    const ctx = await mount({ resolutionMs: 1, windowMs: 2_000, windowCount: 2, warnP99Ms: 1_000 })
    const before = ctx.loopHealth.snapshot()?.current.majorGcMs ?? 0
    gc({ type: 'minor' })
    const afterMinor = ctx.loopHealth.snapshot()?.current.majorGcMs ?? 0
    expect(afterMinor).toBe(before)
    for (let index = 0; index < 5; index += 1) {
      const retained: Array<{ readonly values: number[] }> = []
      for (let item = 0; item < 500; item += 1) retained.push({ values: Array<number>(100).fill(item) })
      gc()
    }
    await delay(100)
    const afterMajor = ctx.loopHealth.snapshot()?.current.majorGcMs ?? 0
    expect(afterMajor).toBeGreaterThan(before)
  })

  it('uses documented defaults when configuration omits every field', async () => {
    const ctx = await mount({})
    const snapshot = ctx.loopHealth.snapshot()
    expect(snapshot?.current.count).toEqual(expect.any(Number))
    expect(snapshot?.windows).toEqual([])
    const directCtx = new Context()
    contexts.push(directCtx)
    const direct = new LoopHealthMonitor(directCtx, {})
    expect(direct.snapshot()?.windows).toEqual([])
    await directCtx.fiber.dispose()
  })

  it('validates resolution, window, count, and warning configuration naming the field', async () => {
    for (const [field, value] of [
      ['resolutionMs', 0],
      ['resolutionMs', 1.5],
      ['windowMs', 0],
      ['windowMs', -1],
      ['windowCount', 0],
      ['warnP99Ms', 0],
      ['warnP99Ms', Number.NaN],
      ['warnP99Ms', Number.POSITIVE_INFINITY],
    ] as const) {
      const ctx = new Context()
      contexts.push(ctx)
      await expect(ctx.plugin(LoopHealthMonitor, { [field]: value })).rejects.toThrow(new RegExp(field))
    }
    for (const [field, value] of [
      ['resolutionMs', 0],
      ['windowMs', 0],
      ['windowCount', 0],
    ] as const) {
      expect(() => new LoopHealthMonitor(new Context(), { [field]: value })).toThrow(new RegExp(field))
    }
  })
})
