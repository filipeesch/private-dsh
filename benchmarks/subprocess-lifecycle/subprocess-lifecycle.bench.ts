/** Required subprocess lifecycle budgets: surviving managed groups and contended spawns. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runBuiltBenchmarkWorker } from '../support/built-worker.ts'
import { ciTimeBudget } from '../support/calibration.ts'
import { recordPeakMemory, recordTimings, type BenchmarkCase } from '../support/scaling-report.ts'
import type { SubprocessLifecycleReport } from './subprocess-lifecycle.worker.ts'

const ATTEMPTS = 3
const WORKER_TIMEOUT_MS = 120_000
/** Reference-machine main-thread timer-gap p99 while nine managed groups survive and 40 spawns run. */
const EXPECTED_TIMER_GAP_P99_MS = 25
/** Dimensionless share of wall time spent synchronously in exit probes. */
const EXPECTED_EXIT_PROBE_SHARE = 0.05
const TIMER_GAP_BUDGET_MS = ciTimeBudget(EXPECTED_TIMER_GAP_P99_MS)
const WORKER = join(import.meta.dirname, '..', '.dsh-build', 'subprocess-lifecycle', 'subprocess-lifecycle.worker.js')

const CASE: BenchmarkCase = {
  id: 'subprocess-lifecycle/contended-spawns',
  measures: 'Main-thread timer-gap p99 and share of wall time in synchronous exit probes while nine surviving four-member managed groups are observed and 40 collected-output spawns run under core-scaled background CPU load.',
  affects: 'Every active Agent conversation while the Host launches shell commands and observes managed process groups under CPU contention.',
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)] as number
}

describe('subprocess lifecycle under CPU contention', () => {
  it('keeps the worker-spawn timer-gap p99 and exit-probe share within budget with nine surviving groups', async () => {
    const reports: SubprocessLifecycleReport[] = []
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const root = await mkdtemp(join(tmpdir(), 'dsh-subprocess-bench-'))
      try {
        const run = await runBuiltBenchmarkWorker<SubprocessLifecycleReport>({
          worker: WORKER,
          args: [root],
          timeoutMs: WORKER_TIMEOUT_MS,
        })
        if (run.report === undefined) {
          throw new Error(`subprocess-lifecycle failed: exit=${String(run.exitCode)}, signal=${String(run.signal)}, timedOut=${String(run.timedOut)}\n${run.stderr}`)
        }
        reports.push(run.report)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
    const timerP99 = median(reports.map(report => report.timerGapP99Ms))
    const probeShare = median(reports.map(report => report.exitProbeShare))
    const spawnWall = median(reports.map(report => report.spawnWallMs))
    const peakRss = median(reports.map(report => report.peakRssMb))
    console.log(JSON.stringify({
      benchmark: CASE.id,
      attempts: ATTEMPTS,
      timerGapP99Ms: timerP99,
      exitProbeShare: probeShare,
      spawnWallMs: spawnWall,
      peakRssMedianMb: peakRss,
      budgets: { timerGapP99Ms: TIMER_GAP_BUDGET_MS, exitProbeShare: EXPECTED_EXIT_PROBE_SHARE },
      reports,
    }))
    recordTimings(CASE, {
      timerGapP99Ms: { ms: timerP99, cpuMs: timerP99 },
      spawnWallMs: { ms: spawnWall, cpuMs: spawnWall },
    }, {
      timerGapP99Ms: TIMER_GAP_BUDGET_MS,
      spawnWallMs: ciTimeBudget(5_000),
    })
    recordPeakMemory(CASE, { peakRssMb: peakRss })
    expect(timerP99).toBeLessThanOrEqual(TIMER_GAP_BUDGET_MS)
    expect(probeShare).toBeLessThanOrEqual(EXPECTED_EXIT_PROBE_SHARE)
  }, 300_000)
})
