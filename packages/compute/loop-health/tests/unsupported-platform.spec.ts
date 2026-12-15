import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'

vi.mock('node:perf_hooks', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:perf_hooks')>()
  // The browser preview Worker's `node:perf_hooks` stand-in carries the clock but no event-loop monitor.
  return { ...original, monitorEventLoopDelay: undefined }
})

const { default: LoopHealthMonitor } = await import('../src/index.ts')

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

describe('loop-health on a platform without an event-loop delay monitor', () => {
  it('activates without throwing, logs once, and reports no snapshot', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const info = vi.spyOn(ctx.logger, 'info')
    await ctx.plugin(LoopHealthMonitor, { windowMs: 20 })
    expect(info).toHaveBeenCalledTimes(1)
    expect(String(info.mock.calls[0]?.[0])).toContain('stays inactive')
    expect(ctx.loopHealth.snapshot()).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(ctx.loopHealth.snapshot()).toBeUndefined()
  })

  it('still validates configuration before it checks the platform', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await expect(ctx.plugin(LoopHealthMonitor, { windowMs: 0 })).rejects.toThrow(/windowMs/)
  })
})
