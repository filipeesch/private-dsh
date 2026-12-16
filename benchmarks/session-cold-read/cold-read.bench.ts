/** Required cold Session log read budgets for sliced and worker-backed paths. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runBuiltBenchmarkWorker } from '../support/built-worker.ts'
import { ciTimeBudget, PERFORMANCE_BUDGET_HEADROOM } from '../support/calibration.ts'
import { recordPeakMemory, recordTimings, type BenchmarkCase } from '../support/scaling-report.ts'
import type {
  ColdReadBenchmarkFixture,
  ColdReadBenchmarkPath,
  ColdReadWorkerReport,
} from './cold-read.worker.ts'

/** Deterministic current-generation log used by both base scenarios. */
const EVENTS = 24_000
/** Fresh processes per scenario; the median enforces each timing budget. */
const ATTEMPTS = 5
/** Synthetic fixture scenarios run two samples each to keep the gate bounded. */
const FIXTURE_ATTEMPTS = 2
/** A stuck child is reaped well before the outer test deadline. */
const WORKER_TIMEOUT_MS = 120_000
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

const FIXTURES: Readonly<Record<Exclude<ColdReadBenchmarkFixture, 'base'>, { readonly targetMiB?: number; readonly expectedMainCpuMs: number }>> = {
  'size-0.5': { targetMiB: 0.5, expectedMainCpuMs: 60 },
  'size-1': { targetMiB: 1, expectedMainCpuMs: 120 },
  'size-2': { targetMiB: 2, expectedMainCpuMs: 240 },
  'size-4': { targetMiB: 4, expectedMainCpuMs: 480 },
  compactions: { expectedMainCpuMs: 200 },
}

function rounded(value: number): number {
  return Math.round(value * 10) / 10
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)] as number
}

interface ScenarioSpec {
  readonly path: ColdReadBenchmarkPath
  readonly fixture: ColdReadBenchmarkFixture
  readonly attempts: number
  readonly case: BenchmarkCase
  readonly totalBudgetMs: number
  readonly mainCpuBudgetMs: number
}

const SCENARIOS: readonly ScenarioSpec[] = [
  {
    path: 'sliced',
    fixture: 'base',
    attempts: ATTEMPTS,
    totalBudgetMs: SLICED_TOTAL_WALL_BUDGET_MS,
    mainCpuBudgetMs: Number.POSITIVE_INFINITY,
    case: {
      id: 'session-cold-read/sliced',
      measures: 'Cold read of a deterministic 24,000-event zstd Session log with the worker path disabled; longest synchronous main-thread run and total wall time.',
      affects: 'The Host main thread delaying every active conversation while a closed Session log is opened cold.',
    },
  },
  {
    path: 'worker',
    fixture: 'base',
    attempts: ATTEMPTS,
    totalBudgetMs: WORKER_TOTAL_WALL_BUDGET_MS,
    mainCpuBudgetMs: WORKER_MAIN_CPU_BUDGET_MS,
    case: {
      id: 'session-cold-read/worker',
      measures: 'Cold read of a deterministic 24,000-event zstd Session log through the worker pool; longest main-thread event-loop delay, main-thread CPU, and total wall time.',
      affects: 'The Host main thread while large Session logs are decoded in worker threads.',
    },
  },
  ...(['sliced', 'worker'] as const).flatMap(path => (Object.keys(FIXTURES) as Array<Exclude<ColdReadBenchmarkFixture, 'base'>>).map((fixture): ScenarioSpec => {
    const expected = FIXTURES[fixture]
    return {
      path,
      fixture,
      attempts: FIXTURE_ATTEMPTS,
      totalBudgetMs: ciTimeBudget(1_000),
      mainCpuBudgetMs: ciTimeBudget(expected.expectedMainCpuMs),
      case: {
        id: `session-cold-read/${path}/${fixture}`,
        measures: `Cold read of a deterministic synthetic ${fixture} zstd Session log on the ${path} path; longest synchronous main-thread run, main-thread CPU, and total wall time.`,
        affects: 'The Host main thread while medium-sized or many-compaction Session logs are opened cold.',
      },
    }
  })),
]

async function runScenario(spec: ScenarioSpec): Promise<ColdReadWorkerReport[]> {
  const reports: ColdReadWorkerReport[] = []
  for (let attempt = 0; attempt < spec.attempts; attempt += 1) {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cold-read-bench-root-'))
    try {
      const run = await runBuiltBenchmarkWorker<ColdReadWorkerReport>({
        worker: WORKER,
        args: [root, spec.path, spec.fixture],
        timeoutMs: WORKER_TIMEOUT_MS,
        exposeGc: true,
      })
      if (run.report === undefined) {
        throw new Error(`cold-read ${spec.path}/${spec.fixture} failed: exit=${String(run.exitCode)}, signal=${String(run.signal)}, timedOut=${String(run.timedOut)}\n${run.stderr}`)
      }
      reports.push(run.report)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
  return reports
}

function reportScenario(spec: ScenarioSpec, reports: ColdReadWorkerReport[]): void {
  const longestSamples = reports.map(report => spec.path === 'worker' ? report.maxEventLoopDelayMs : report.maxSyncCpuMs)
  const longestMedian = rounded(median(longestSamples))
  const totalMedian = rounded(median(reports.map(report => report.totalWallMs)))
  const mainCpuMedian = rounded(median(reports.map(report => report.mainThreadCpuMs)))
  const peakRssMedian = rounded(median(reports.map(report => report.peakRssMb)))
  console.log(JSON.stringify({
    benchmark: spec.case.id,
    path: spec.path,
    fixture: spec.fixture,
    events: reports[0]?.events,
    compressedBytes: reports[0]?.compressedBytes,
    attempts: spec.attempts,
    longestSamples: longestSamples.map(rounded),
    longestMedianMs: longestMedian,
    totalMedianMs: totalMedian,
    mainThreadCpuMedianMs: mainCpuMedian,
    peakRssMedianMb: peakRssMedian,
    budgetsMs: {
      longestMainThreadRun: LONGEST_RUN_BUDGET_MS,
      totalWall: spec.totalBudgetMs,
      mainThreadCpu: spec.mainCpuBudgetMs,
    },
    reports,
  }))
  recordTimings(spec.case, {
    longestMainThreadRunMs: { ms: longestMedian, cpuMs: longestMedian },
    totalWallMs: { ms: totalMedian, cpuMs: mainCpuMedian },
    ...Number.isFinite(spec.mainCpuBudgetMs) ? { mainThreadCpuMs: { ms: mainCpuMedian, cpuMs: mainCpuMedian } } : {},
  }, {
    longestMainThreadRunMs: LONGEST_RUN_BUDGET_MS,
    totalWallMs: spec.totalBudgetMs,
    ...Number.isFinite(spec.mainCpuBudgetMs) ? { mainThreadCpuMs: spec.mainCpuBudgetMs } : {},
  })
  recordPeakMemory(spec.case, { peakRssMb: peakRssMedian })
  expect(longestMedian).toBeLessThanOrEqual(LONGEST_RUN_BUDGET_MS)
  expect(mainCpuMedian).toBeLessThanOrEqual(spec.mainCpuBudgetMs)
  expect(totalMedian).toBeLessThanOrEqual(spec.totalBudgetMs)
}

describe('cold Session log read on the Host main thread', () => {
  for (const spec of SCENARIOS) {
    const name = spec.fixture === 'base' ? `${spec.path} base log` : `${spec.path} ${spec.fixture} log`
    it(`keeps the ${name} within the main-thread occupation and CPU budgets`, async () => {
      const reports = await runScenario(spec)
      reportScenario(spec, reports)
      if (spec.fixture === 'base') expect(reports[0]?.events).toBe(EVENTS)
      if (spec.fixture === 'compactions') expect(reports[0]?.events).toBeGreaterThan(1_700)
    }, 300_000)
  }

  it('documents the reference budget arithmetic', () => {
    expect(LONGEST_RUN_BUDGET_MS).toBe(Math.ceil(EXPECTED_LONGEST_RUN_MS * 2 * PERFORMANCE_BUDGET_HEADROOM))
    expect(LONGEST_RUN_BUDGET_MS).toBe(40)
    expect(WORKER_MAIN_CPU_BUDGET_MS).toBe(500)
  })
})
