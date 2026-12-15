/** Required cold Session log read budgets for sliced and worker-backed paths. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runBuiltBenchmarkWorker } from '../support/built-worker.ts'
import { ciTimeBudget, PERFORMANCE_BUDGET_HEADROOM } from '../support/calibration.ts'
import { recordPeakMemory, recordTimings, type BenchmarkCase } from '../support/scaling-report.ts'
import type { ColdReadBenchmarkScenario, ColdReadWorkerReport } from './cold-read.worker.ts'

/** Deterministic current-generation log used by both scenarios. */
const EVENTS = 24_000
/** Fresh processes per scenario; the median enforces each timing budget. */
const ATTEMPTS = 5
/** A stuck child is reaped well before the outer test deadline. */
const WORKER_TIMEOUT_MS = 60_000
/** Reference-machine longest synchronous main-thread run; CI scales this expectation. */
const EXPECTED_LONGEST_RUN_MS = 16
/** Reference-machine main-thread CPU ceiling for a worker-backed 24,000-event read. */
const EXPECTED_WORKER_MAIN_CPU_MS = 200
const LONGEST_RUN_BUDGET_MS = ciTimeBudget(EXPECTED_LONGEST_RUN_MS)
const WORKER_MAIN_CPU_BUDGET_MS = ciTimeBudget(EXPECTED_WORKER_MAIN_CPU_MS)
/** Worker path has no single decode slice; total wall budget covers scheduling and transfer overhead. */
const WORKER_TOTAL_WALL_BUDGET_MS = ciTimeBudget(500)
const SLICED_TOTAL_WALL_BUDGET_MS = ciTimeBudget(250)
const WORKER = join(import.meta.dirname, '..', '.dsh-build', 'session-cold-read', 'cold-read.worker.js')

const SCENARIO_CASES: Readonly<Record<ColdReadBenchmarkScenario, { readonly case: BenchmarkCase; readonly totalBudgetMs: number }>> = {
  sliced: {
    case: {
      id: 'session-cold-read/sliced',
      measures: 'Cold read of a deterministic 24,000-event zstd Session log with the worker path disabled; longest synchronous main-thread run and total wall time.',
      affects: 'The Host main thread delaying every active conversation while a closed Session log is opened cold.',
    },
    totalBudgetMs: SLICED_TOTAL_WALL_BUDGET_MS,
  },
  worker: {
    case: {
      id: 'session-cold-read/worker',
      measures: 'Cold read of a deterministic 24,000-event zstd Session log through the worker pool; longest main-thread event-loop delay, main-thread CPU, and total wall time.',
      affects: 'The Host main thread while large Session logs are decoded in worker threads.',
    },
    totalBudgetMs: WORKER_TOTAL_WALL_BUDGET_MS,
  },
}

function rounded(value: number): number {
  return Math.round(value * 10) / 10
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)] as number
}

describe('cold Session log read on the Host main thread', () => {
  for (const scenario of ['sliced', 'worker'] as const) {
    it(`keeps the ${scenario} path within the main-thread occupation and ${scenario === 'worker' ? 'CPU' : 'wall'} budgets`, async () => {
      const reports: ColdReadWorkerReport[] = []
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        const root = await mkdtemp(join(tmpdir(), 'dsh-cold-read-bench-root-'))
        try {
          const run = await runBuiltBenchmarkWorker<ColdReadWorkerReport>({
            worker: WORKER,
            args: [root, scenario],
            timeoutMs: WORKER_TIMEOUT_MS,
            exposeGc: true,
          })
          if (run.report === undefined) {
            throw new Error(`cold-read ${scenario} failed: exit=${String(run.exitCode)}, signal=${String(run.signal)}, timedOut=${String(run.timedOut)}\n${run.stderr}`)
          }
          reports.push(run.report)
        } finally {
          await rm(root, { recursive: true, force: true })
        }
      }
      const longestSamples = reports.map(report => scenario === 'worker' ? report.maxEventLoopDelayMs : report.maxSyncCpuMs)
      const longestMedian = rounded(median(longestSamples))
      const totalMedian = rounded(median(reports.map(report => report.totalWallMs)))
      const mainCpuMedian = rounded(median(reports.map(report => report.mainThreadCpuMs)))
      const peakRssMedian = rounded(median(reports.map(report => report.peakRssMb)))
      const spec = SCENARIO_CASES[scenario]
      console.log(JSON.stringify({
        benchmark: spec.case.id,
        events: EVENTS,
        attempts: ATTEMPTS,
        longestSamples: longestSamples.map(rounded),
        longestMedianMs: longestMedian,
        totalMedianMs: totalMedian,
        mainThreadCpuMedianMs: mainCpuMedian,
        peakRssMedianMb: peakRssMedian,
        budgetsMs: {
          longestMainThreadRun: LONGEST_RUN_BUDGET_MS,
          totalWall: spec.totalBudgetMs,
          ...scenario === 'worker' ? { mainThreadCpu: WORKER_MAIN_CPU_BUDGET_MS } : {},
        },
        reports,
      }))
      recordTimings(spec.case, {
        longestMainThreadRunMs: { ms: longestMedian, cpuMs: longestMedian },
        totalWallMs: { ms: totalMedian, cpuMs: mainCpuMedian },
      }, {
        longestMainThreadRunMs: LONGEST_RUN_BUDGET_MS,
        totalWallMs: spec.totalBudgetMs,
      })
      recordPeakMemory(spec.case, { peakRssMb: peakRssMedian })
      expect(longestMedian).toBeLessThanOrEqual(LONGEST_RUN_BUDGET_MS)
      expect(totalMedian).toBeLessThanOrEqual(spec.totalBudgetMs)
      if (scenario === 'worker') expect(mainCpuMedian).toBeLessThanOrEqual(WORKER_MAIN_CPU_BUDGET_MS)
    }, 180_000)
  }

  it('documents the reference budget arithmetic', () => {
    expect(LONGEST_RUN_BUDGET_MS).toBe(Math.ceil(EXPECTED_LONGEST_RUN_MS * 2 * PERFORMANCE_BUDGET_HEADROOM))
    expect(LONGEST_RUN_BUDGET_MS).toBe(40)
    expect(WORKER_MAIN_CPU_BUDGET_MS).toBe(500)
  })
})
