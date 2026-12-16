import { describe, expect, it, vi } from 'vitest'
import { spawnSubprocess } from '../src/spawn.ts'
import {
  EXIT_SWEEP_COST_MULTIPLIER,
  EXIT_SWEEP_MAX_SETTLEMENT_DELAY_MS,
  EXIT_SWEEP_MIN_INTERVAL_MS,
  ExitSweeper,
} from '../src/exit-sweeper.ts'

const spec = {
  argv: ['sleep', '60'],
  cwd: process.cwd(),
  stdio: { stdin: 'ignore' as const, stdout: { maxBytes: 1000 }, stderr: { maxBytes: 1000 } },
  graceMs: 3_000,
}

describe('ExitSweeper', () => {
  it('keeps one pending timer across nine surviving groups', async () => {
    vi.useFakeTimers()
    try {
      const probes = Array.from({ length: 9 }, () => vi.fn(() => true))
      const sweeper = new ExitSweeper()
      const waits = probes.map(probe => sweeper.observe(probe))
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(EXIT_SWEEP_MIN_INTERVAL_MS)
      expect(probes.every(probe => probe.mock.calls.length === 1)).toBe(true)
      expect(vi.getTimerCount()).toBe(1)
      // Resolving nothing keeps all nine pending and avoids dangling promises in the test.
      vi.getTimerCount()
      sweeper.sweepNow()
      expect(probes.every(probe => probe.mock.calls.length === 2)).toBe(true)
      await Promise.resolve()
      expect(waits).toHaveLength(9)
    } finally {
      vi.useRealTimers()
    }
  })

  it('backs off to 19 x the measured sweep duration', async () => {
    vi.useFakeTimers()
    try {
      let now = 1_000
      const sweeper = new ExitSweeper({ now: () => now })
      const slowProbe = vi.fn(() => {
        now += 20
        return true
      })
      void sweeper.observe(slowProbe)
      await vi.advanceTimersByTimeAsync(EXIT_SWEEP_MIN_INTERVAL_MS)
      expect(slowProbe).toHaveBeenCalledTimes(1)
      const nextDelay = EXIT_SWEEP_COST_MULTIPLIER * 20
      await vi.advanceTimersByTimeAsync(nextDelay - 1)
      expect(slowProbe).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(slowProbe).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never sweeps faster than the minimum interval after a fast sweep', async () => {
    vi.useFakeTimers()
    try {
      const sweeper = new ExitSweeper()
      const probe = vi.fn(() => true)
      void sweeper.observe(probe)
      await vi.advanceTimersByTimeAsync(EXIT_SWEEP_MIN_INTERVAL_MS)
      expect(probe).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(EXIT_SWEEP_MIN_INTERVAL_MS - 1)
      expect(probe).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(probe).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('pulls a first sweep in to at most 250 ms after settlement', async () => {
    vi.useFakeTimers()
    try {
      let now = 0
      const sweeper = new ExitSweeper({ now: () => now })
      const slow = vi.fn(() => {
        now += 20
        return true
      })
      void sweeper.observe(slow)
      await vi.advanceTimersByTimeAsync(EXIT_SWEEP_MIN_INTERVAL_MS)
      expect(slow).toHaveBeenCalledTimes(1)
      // A group that settles right after the slow sweep is observed by the aged cap.
      const fresh = vi.fn(() => true)
      void sweeper.observe(fresh)
      await vi.advanceTimersByTimeAsync(EXIT_SWEEP_MAX_SETTLEMENT_DELAY_MS - 1)
      expect(fresh).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(fresh).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('sweeps immediately on demand and resolves dead groups once', async () => {
    vi.useFakeTimers()
    try {
      const sweeper = new ExitSweeper()
      let live = true
      const probe = vi.fn(() => live)
      const wait = sweeper.observe(probe)
      sweeper.sweepNow()
      expect(probe).toHaveBeenCalledTimes(1)
      live = false
      sweeper.sweepNow()
      await expect(wait).resolves.toBeUndefined()
      expect(probe).toHaveBeenCalledTimes(2)
      // No pending groups: an empty sweep is a no-op and schedules nothing.
      sweeper.sweepNow()
      expect(probe).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('coalesces an immediate request raised during a sweep and accepts a group registered mid-sweep', async () => {
    vi.useFakeTimers()
    try {
      const sweeper = new ExitSweeper()
      const added = vi.fn(() => false)
      let addedWait: Promise<void> | undefined
      let requested = false
      const first = vi.fn(() => {
        if (!requested) {
          requested = true
          sweeper.sweepNow()
          addedWait = sweeper.observe(added)
          sweeper.sweepNow()
        }
        return true
      })
      const wait = sweeper.observe(first)
      sweeper.sweepNow()
      expect(first).toHaveBeenCalledTimes(2)
      // The re-entrant request ran a second sweep after the first completed.
      expect(added).toHaveBeenCalledTimes(1)
      await addedWait
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(EXIT_SWEEP_MIN_INTERVAL_MS)
      expect(first).toHaveBeenCalledTimes(3)
      expect(wait).toBeInstanceOf(Promise)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not probe a process group while its leader has not settled', async () => {
    const realKill = process.kill.bind(process)
    let groupProbes = 0
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (typeof target === 'number' && target < 0 && signal === 0) {
        groupProbes += 1
        return true
      }
      return realKill(target, signal)
    })
    const running = spawnSubprocess(spec, {
      platform: 'linux',
      sweeper: new ExitSweeper({ now: () => Date.now() }),
    })
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      vi.advanceTimersByTime(10_000)
      expect(groupProbes).toBe(0)
    } finally {
      vi.useRealTimers()
      killSpy.mockRestore()
      running.terminate()
      await running.done
      await expect(running.waitForExit()).resolves.toBe(true)
    }
  })
})
