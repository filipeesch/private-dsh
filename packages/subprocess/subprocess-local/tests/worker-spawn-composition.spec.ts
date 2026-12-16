import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { ShellExecution } from '@deepseek-ai/dsh-shell'
import WorkerPoolService from '@deepseek-ai/dsh-worker-pool'
import type { SpawnWorkerStream, SpawnWorkerStreamOptions } from '../src/spawn.ts'

function workerPoolEntry(taskTimeoutMs: number | undefined): string[] {
  const config = taskTimeoutMs === undefined ? [] : ['  config:', `    defaultTaskTimeoutMs: ${taskTimeoutMs}`]
  return ["- name: 'cordis:workerPool'", ...config]
}

async function composition(
  root: string,
  withWorker: boolean,
  poolTaskTimeoutMs?: number,
  spawnWorkers?: number,
): Promise<Context> {
  const configPath = join(root, withWorker ? 'cordis-worker.yml' : 'cordis-main.yml')
  await writeFile(configPath, [
    ...withWorker ? workerPoolEntry(poolTaskTimeoutMs) : [],
    "- name: 'cordis:subprocessLocal'",
    ...spawnWorkers === undefined ? [] : ['  config:', `    spawnWorkers: ${spawnWorkers}`],
    "- name: 'cordis:bashLocal'",
    '  config:',
    `    cwd: ${JSON.stringify(root)}`,
    '    graceMs: 200',
  ].join('\n') + '\n')
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, {
    include: Include,
    ...withWorker ? { workerPool: WorkerPoolService } : {},
    subprocessLocal: LocalSubprocessRuntime,
    bashLocal: LocalBashExecutor,
  })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  // Force the POSIX fallback owner so the worker path is exercised on Linux runners too,
  // where native scope containment would otherwise bypass the fallback spawn.
  ;(ctx.subprocess as LocalSubprocessRuntime).internals = { platform: 'darwin' }
  return ctx
}

async function waitGone(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`pid ${pid} still alive after ${timeoutMs}ms`)
}

describe('worker spawn through a real cordis.yml Loader composition with bash-local', () => {
  it('runs a command through the worker path with output and status equal to the main-thread path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-worker-spawn-composition-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const pidFile = join(root, 'command.pid')
    const command = `echo $$ > ${pidFile}; echo worker-output; echo worker-error >&2; exit 3`
    const workerCtx = await composition(root, true)
    const mainCtx = await composition(root, false)
    onTestFinished(async () => {
      await workerCtx.fiber.dispose().catch(() => {})
      await mainCtx.fiber.dispose().catch(() => {})
    })
    const workerWarn = vi.spyOn(workerCtx.logger, 'warn').mockImplementation(() => {})
    const mainWarn = vi.spyOn(mainCtx.logger, 'warn').mockImplementation(() => {})
    const workerBash = workerCtx.shell as LocalBashExecutor
    const mainBash = mainCtx.shell as LocalBashExecutor
    const run = async (bash: LocalBashExecutor): Promise<Awaited<ReturnType<ShellExecution['result']>>> =>
      (await bash.execute(bash.resolve({ command, stdoutMaxBytes: 64_000 }))).result()
    const workerResult = await run(workerBash)
    const mainResult = await run(mainBash)
    expect(workerResult.exitCode).toBe(3)
    expect(workerResult.stdout.text).toBe('worker-output\n')
    expect(workerResult.stderr.text).toBe('worker-error\n')
    expect(workerResult.exitCode).toBe(mainResult.exitCode)
    expect(workerResult.stdout.text).toBe(mainResult.stdout.text)
    expect(workerResult.stderr.text).toBe(mainResult.stderr.text)
    expect(workerWarn.mock.calls.map(call => String(call[0])).some(message => message.includes('spawn worker is unavailable'))).toBe(false)
    expect(mainWarn.mock.calls.map(call => String(call[0])).some(message => message.includes('spawn worker is unavailable'))).toBe(true)
    const pid = Number((await readFile(pidFile, 'utf8')).trim())
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true)
    await waitGone(pid)
  }, 30_000)

  it('runs a command longer than the pool call timeout to completion through bash-local', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-worker-spawn-long-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const command = 'echo start; sleep 3; echo end'
    const workerCtx = await composition(root, true, 1_000)
    const mainCtx = await composition(root, false)
    onTestFinished(async () => {
      await workerCtx.fiber.dispose().catch(() => {})
      await mainCtx.fiber.dispose().catch(() => {})
    })
    const run = async (ctx: Context) => {
      const bash = ctx.shell as LocalBashExecutor
      return (await bash.execute(bash.resolve({ command, stdoutMaxBytes: 64_000 }))).result()
    }
    const workerResult = await run(workerCtx)
    const mainResult = await run(mainCtx)
    expect(mainResult.stdout.text).toBe('start\nend\n')
    expect(workerResult.exitCode).toBe(0)
    expect(workerResult.stdout.text).toBe(mainResult.stdout.text)
    expect(workerResult.timedOut).toBe(false)
  }, 30_000)

  it('still ends a worker-spawned command at the shell timeout and leaves no group member alive', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-worker-spawn-shell-timeout-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const pidFile = join(root, 'descendant.pid')
    const ctx = await composition(root, true, 1_000)
    onTestFinished(async () => { await ctx.fiber.dispose().catch(() => {}) })
    const bash = ctx.shell as LocalBashExecutor
    const result = await (await bash.execute(bash.resolve({
      command: `sleep 60 & echo $! > ${pidFile}; wait`,
      timeoutMs: 2_500,
      stdoutMaxBytes: 64_000,
    }))).result()
    expect(result.timedOut).toBe(true)
    const descendant = Number((await readFile(pidFile, 'utf8')).trim())
    await waitGone(descendant)
  }, 30_000)

  it.each([
    { spawnWorkers: 1, streams: 1, label: 'the single worker is occupied' },
    { spawnWorkers: 2, streams: 2, label: 'a second worker is free' },
  ])('with spawnWorkers $spawnWorkers, a later spawn uses the worker path only when $label', async ({ spawnWorkers, streams }) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-worker-spawn-busy-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const ctx = await composition(root, true, undefined, spawnWorkers)
    onTestFinished(async () => { await ctx.fiber.dispose().catch(() => {}) })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const realPool = ctx.workerPool.pool({
      name: 'busy-spawn-pool',
      entry: new URL('../src/spawn-worker.ts', import.meta.url),
      size: spawnWorkers,
    })
    let streamCalls = 0
    const counted: SpawnWorkerStream = {
      stream<T>(handler: string, input: unknown, options?: SpawnWorkerStreamOptions) {
        streamCalls += 1
        return realPool.stream<T>(handler, input, options)
      },
      dispose: async () => { await realPool.dispose() },
    }
    ;(ctx.subprocess as LocalSubprocessRuntime).internals = { platform: 'darwin', workerPool: counted }
    const stdio = { stdin: 'ignore' as const, stdout: { maxBytes: 64_000 }, stderr: { maxBytes: 64_000 } }
    const long = ctx.subprocess.spawn({ argv: ['bash', '-c', 'sleep 60'], cwd: root, stdio, graceMs: 200 })
    const started = Date.now()
    const second = ctx.subprocess.spawn({ argv: ['bash', '-c', 'echo busy-fallback'], cwd: root, stdio, graceMs: 200 })
    const outcome = await second.done
    expect(outcome.exitCode).toBe(0)
    expect(second.collected.stdout?.readFrom(0).text).toBe('busy-fallback\n')
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(streamCalls).toBe(streams)
    long.terminate()
    await long.done
    await long.waitForExit()
    expect(warn.mock.calls.map(call => String(call[0])).some(message => message.includes('spawn worker is unavailable'))).toBe(false)
  }, 30_000)

  it('runs a spawn on the main thread within 2 s when every worker holds a long command, and the releasing command completes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-worker-spawn-full-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const ctx = await composition(root, true, undefined, 2)
    onTestFinished(async () => { await ctx.fiber.dispose().catch(() => {}) })
    vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    ;(ctx.subprocess as LocalSubprocessRuntime).internals = { platform: 'darwin' }
    const stdio = { stdin: 'ignore' as const, stdout: { maxBytes: 64_000 }, stderr: { maxBytes: 64_000 } }
    const pidFile = join(root, 'long.pid')
    const longs = [
      ctx.subprocess.spawn({ argv: ['bash', '-c', `echo $$ > ${pidFile}; exec sleep 60`], cwd: root, stdio, graceMs: 200 }),
      ctx.subprocess.spawn({ argv: ['bash', '-c', 'sleep 60'], cwd: root, stdio, graceMs: 200 }),
    ]
    const started = Date.now()
    // The third command stops the first long one: it must not wait for a worker slot.
    const releaser = ctx.subprocess.spawn({
      argv: ['bash', '-c', `sleep 0.2; kill $(cat ${pidFile})`],
      cwd: root,
      stdio,
      graceMs: 200,
    })
    await expect(releaser.done).resolves.toMatchObject({ exitCode: 0 })
    await expect(longs[0]!.done).resolves.toMatchObject({ signal: 'SIGTERM' })
    expect(Date.now() - started).toBeLessThan(2_000)
    longs[1]!.terminate()
    await longs[1]!.done
    await longs[1]!.waitForExit()
  }, 30_000)

  it('rejects an invalid spawnWorkers value naming the field', () => {
    for (const spawnWorkers of [0, -1, 1.5, Number.NaN]) {
      expect(() => new LocalSubprocessRuntime(new Context(), { spawnWorkers })).toThrow(/spawnWorkers/)
      expect(() => LocalSubprocessRuntime.Config({ spawnWorkers })).toThrow()
    }
    expect(LocalSubprocessRuntime.Config({})).toEqual({ spawnWorkers: 2 })
  })

  it('releases the worker slot and aborts its stream after a grace-settled background descendant', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-worker-spawn-slot-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const ctx = await composition(root, true)
    onTestFinished(async () => { await ctx.fiber.dispose().catch(() => {}) })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const realPool = ctx.workerPool.pool({
      name: 'observable-spawn-pool',
      entry: new URL('../src/spawn-worker.ts', import.meta.url),
      size: 1,
    })
    let streamCalls = 0
    let activeStreams = 0
    let lastSignal: AbortSignal | undefined
    const observed: SpawnWorkerStream = {
      stream<T>(
        handler: string,
        input: unknown,
        options?: { readonly signal?: AbortSignal; readonly batchSize?: number },
      ): AsyncIterable<readonly T[]> {
        streamCalls += 1
        activeStreams += 1
        lastSignal = options?.signal
        const inner = realPool.stream<T>(handler, input, options)
        return (async function* () {
          try {
            for await (const batch of inner) yield batch
          } finally {
            activeStreams -= 1
          }
        })()
      },
      dispose: async () => { await realPool.dispose() },
    }
    const runtime = ctx.subprocess as InstanceType<typeof LocalSubprocessRuntime>
    runtime.internals = { platform: 'darwin', workerPool: observed }
    const stdio = { stdin: 'ignore' as const, stdout: { maxBytes: 64_000 }, stderr: { maxBytes: 64_000 } }
    const first = ctx.subprocess.spawn({
      argv: ['bash', '-c', 'sleep 5 & echo hi'],
      cwd: root,
      stdio,
      graceMs: 300,
    })
    const started = Date.now()
    const firstOutcome = await first.done
    expect(firstOutcome.exitCode).toBe(0)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(first.collected.stdout?.readFrom(0).text).toBe('hi\n')
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline && activeStreams > 0) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(activeStreams).toBe(0)
    expect(lastSignal?.aborted).toBe(true)

    const second = ctx.subprocess.spawn({
      argv: ['bash', '-c', 'echo second'],
      cwd: root,
      stdio,
      graceMs: 300,
    })
    const secondOutcome = await second.done
    expect(secondOutcome.exitCode).toBe(0)
    expect(second.collected.stdout?.readFrom(0).text).toBe('second\n')
    expect(streamCalls).toBe(2)
    expect(warn.mock.calls.map(call => String(call[0])).some(message => message.includes('spawn worker is unavailable'))).toBe(false)

    first.terminate()
    await expect(first.waitForExit()).resolves.toBe(true)
  }, 30_000)

  it('settles bash-local commands with background descendants at grace on both paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-worker-bash-bg-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const workerCtx = await composition(root, true)
    const mainCtx = await composition(root, false)
    onTestFinished(async () => {
      await workerCtx.fiber.dispose().catch(() => {})
      await mainCtx.fiber.dispose().catch(() => {})
    })
    const command = 'sleep 5 & echo bg-output'
    const run = async (ctx: Context) => {
      const bash = ctx.shell as LocalBashExecutor
      const started = Date.now()
      const result = await (await bash.execute(bash.resolve({ command, stdoutMaxBytes: 64_000 }))).result()
      return { result, elapsed: Date.now() - started }
    }
    const worker = await run(workerCtx)
    const main = await run(mainCtx)
    expect(main.result.exitCode).toBe(0)
    expect(main.result.stdout.text).toBe('bg-output\n')
    expect(worker.result.exitCode).toBe(main.result.exitCode)
    expect(worker.result.stdout.text).toBe(main.result.stdout.text)
    expect(worker.result.stderr.text).toBe(main.result.stderr.text)
    expect(worker.elapsed).toBeLessThan(2_500)
    expect(main.elapsed).toBeLessThan(2_500)
  }, 30_000)
})
