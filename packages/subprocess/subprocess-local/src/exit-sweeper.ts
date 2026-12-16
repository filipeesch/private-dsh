/**
 * Shared managed-range exit observation for one subprocess provider. Pending
 * groups are probed together in one sweep, and the next sweep is delayed by
 * the measured sweep cost so probing stays below a bounded share of
 * main-thread time. The timer stays ref'd while a group is pending: an awaited
 * teardown must keep the event loop alive until the range really exits.
 * @module dsh-subprocess-local/exit-sweeper
 */

/** Minimum delay between two sweeps. */
export const EXIT_SWEEP_MIN_INTERVAL_MS = 15
/** Cost multiplier applied to the last sweep duration to keep probing under 5% of thread time. */
export const EXIT_SWEEP_COST_MULTIPLIER = 19
/** Upper bound on how long a newly settled leader waits for its first sweep. */
export const EXIT_SWEEP_MAX_SETTLEMENT_DELAY_MS = 250

/** Injectable clock used to measure sweep duration and settlement age. */
export interface ExitSweeperClock {
  /** Current time in milliseconds. */
  readonly now: () => number
}

interface PendingGroup {
  probe: () => boolean
  resolve: () => void
  settledAt: number
  fresh: boolean
}

/**
 * One provider-wide exit observer. Each pending group is probed by a shared
 * sweep; a probe returning false removes the group and resolves its wait.
 */
export class ExitSweeper {
  private readonly now: () => number
  private readonly pending = new Set<PendingGroup>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private timerDueAt: number | undefined
  private lastDurationMs = 0
  private sweeping = false
  private sweepRequested = false

  /**
   * @param clock - injectable clock; defaults to `Date.now`.
   */
  constructor(clock: ExitSweeperClock = { now: () => Date.now() }) {
    this.now = clock.now
  }

  /**
   * Register one group for shared exit observation.
   * @param probe - returns whether the group is still live; called at most once per sweep.
   * @returns resolves when a sweep observes the group empty.
   */
  observe(probe: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      this.pending.add({ probe, resolve, settledAt: this.now(), fresh: true })
      if (!this.sweeping) this.arm(this.nextDueAt())
    })
  }

  /**
   * Run a sweep immediately, cancelling the scheduled timer. Used by
   * termination, provider disposal, and host exit so escalation is not delayed.
   */
  sweepNow(): void {
    if (this.pending.size === 0) return
    this.cancelTimer()
    if (this.sweeping) {
      this.sweepRequested = true
      return
    }
    this.sweep()
  }

  private nextDueAt(): number {
    const now = this.now()
    let due = now + Math.max(EXIT_SWEEP_MIN_INTERVAL_MS, EXIT_SWEEP_COST_MULTIPLIER * this.lastDurationMs)
    for (const group of this.pending) {
      if (!group.fresh) continue
      due = Math.min(due, Math.max(now, group.settledAt + EXIT_SWEEP_MAX_SETTLEMENT_DELAY_MS))
    }
    return due
  }

  private arm(dueAt: number): void {
    if (this.timer !== undefined && this.timerDueAt !== undefined && this.timerDueAt <= dueAt) return
    this.cancelTimer()
    this.timerDueAt = dueAt
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.timerDueAt = undefined
      this.sweep()
    }, Math.max(0, dueAt - this.now()))
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.timerDueAt = undefined
  }

  private sweep(): void {
    if (this.pending.size === 0) return
    this.sweeping = true
    const start = this.now()
    for (const group of [...this.pending]) {
      if (!this.pending.has(group)) continue
      if (group.probe()) {
        group.fresh = false
        continue
      }
      this.pending.delete(group)
      group.resolve()
    }
    this.lastDurationMs = this.now() - start
    this.sweeping = false
    if (this.sweepRequested) {
      this.sweepRequested = false
      this.sweepNow()
      return
    }
    if (this.pending.size > 0) this.arm(this.nextDueAt())
  }
}
