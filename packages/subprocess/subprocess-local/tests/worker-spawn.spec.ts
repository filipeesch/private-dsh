import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import WorkerPoolService from '@deepseek-ai/dsh-worker-pool'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { SubprocessHandle, SubprocessOutputReader, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { spawnSubprocess, type LocalSubprocessHandle, type SpawnWorkerStream, type SpawnWorkerStreamOptions } from '../src/spawn.ts'

const execFileAsync = promisify(execFile)
const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-subprocess-worker-'))
  roots.push(root)
  return root
}

function shellArgv(command: string): string[] {
  return ['bash', '-c', command]
}

function spec(command: string, overrides: Partial<SubprocessSpawnSpec> = {}): SubprocessSpawnSpec {
  return {
    argv: shellArgv(command),
    cwd: process.cwd(),
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 64_000, spill: { maxBytes: 1024 * 1024 } },
      stderr: { maxBytes: 64_000, spill: { maxBytes: 1024 * 1024 } },
    },
    graceMs: 3_000,
    ...overrides,
  }
}

async function workerPool(taskTimeoutMs?: number): Promise<SpawnWorkerStream> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(WorkerPoolService)
  return ctx.workerPool.pool({
    name: `spawn-test-${Math.random().toString(36).slice(2)}`,
    entry: new URL('../src/spawn-worker.ts', import.meta.url),
    size: 1,
    ...taskTimeoutMs === undefined ? {} : { taskTimeoutMs },
  })
}

async function spawnPath(mode: 'main' | 'worker', command: string, overrides: Partial<SubprocessSpawnSpec> = {}, onFallback?: (reason: string) => void): Promise<LocalSubprocessHandle> {
  if (mode === 'main') return spawnSubprocess(spec(command, overrides))
  const pool = await workerPool()
  return spawnSubprocess(spec(command, overrides), { workerPool: pool, onWorkerFallback: onFallback })
}

function final(reader: SubprocessOutputReader | undefined) {
  const read = reader!.readFrom(0)
  return { text: read.text, truncated: read.lossy, ...read.spillPath !== undefined ? { spillPath: read.spillPath } : {} }
}

async function finish(handle: SubprocessHandle) {
  const outcome = await handle.done
  return { ...outcome, stdout: final(handle.collected.stdout), stderr: final(handle.collected.stderr) }
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let content = ''
    try {
      content = await readFile(path, 'utf8')
    } catch (_error) {
      // The child has not written the file yet.
    }
    if (content.trim().length > 0) return content.trim()
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`file ${path} was not written`)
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

/** Returns the `ps` state letter of a process, or undefined when it no longer exists (defunct processes report `Z`). */
async function processState(pid: number): Promise<string | undefined> {
  const { stdout } = await execFileAsync('ps', ['-o', 'stat=', '-p', String(pid)]).catch(() => ({ stdout: '' }))
  const state = stdout.trim()
  return state === '' ? undefined : state
}

const suite = process.platform === 'win32' ? describe.skip : describe

suite('worker-backed collected-output spawn', () => {
  it.each(['main', 'worker'] as const)('%s path: collects output and exit status', async (mode) => {
    const result = await finish(await spawnPath(mode, 'echo out; echo err >&2; exit 3'))
    expect(result).toMatchObject({
      exitCode: 3,
      signal: null,
      stdout: { text: 'out\n', truncated: false },
      stderr: { text: 'err\n', truncated: false },
    })
  })

  it.each(['main', 'worker'] as const)('%s path: terminates with SIGTERM', async (mode) => {
    const handle = await spawnPath(mode, 'sleep 60', { graceMs: 200 })
    await new Promise(resolve => setTimeout(resolve, 50))
    handle.terminate()
    const outcome = await handle.done
    expect(outcome.signal).toBe('SIGTERM')
    await expect(handle.waitForExit()).resolves.toBe(true)
  })

  it.each(['main', 'worker'] as const)('%s path: aborts while running', async (mode) => {
    const controller = new AbortController()
    const handle = await spawnPath(mode, 'echo ready; exec sleep 60', { signal: controller.signal, graceMs: 200 })
    const reader = handle.collected.stdout!
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && !reader.readFrom(0).text.includes('ready')) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    controller.abort('stop')
    const outcome = await handle.done
    expect(outcome.signal).toBe('SIGTERM')
  })

  it.each(['main', 'worker'] as const)('%s path: settles at grace while a background descendant holds output', async (mode) => {
    const started = Date.now()
    const handle = await spawnPath(mode, 'sleep 5 & echo hi', { graceMs: 1_000 })
    const outcome = await handle.done
    const elapsed = Date.now() - started
    expect(outcome).toMatchObject({ exitCode: 0, signal: null })
    expect(elapsed).toBeGreaterThanOrEqual(900)
    expect(elapsed).toBeLessThan(2_500)
    expect(final(handle.collected.stdout)).toMatchObject({ text: 'hi\n', truncated: false })
    expect(final(handle.collected.stderr)).toMatchObject({ text: '', truncated: false })
    handle.terminate()
    await expect(handle.waitForExit()).resolves.toBe(true)
  }, 15_000)

  it('collects output a background descendant writes before the grace boundary on both paths', async () => {
    const read = async (mode: 'main' | 'worker') => {
      const started = Date.now()
      const handle = await spawnPath(mode, '(sleep 0.3; echo late) & echo first', { graceMs: 1_000 })
      const outcome = await handle.done
      const elapsed = Date.now() - started
      const result = { outcome, stdout: final(handle.collected.stdout), stderr: final(handle.collected.stderr), elapsed }
      await expect(handle.waitForExit()).resolves.toBe(true)
      return result
    }
    const main = await read('main')
    const worker = await read('worker')
    expect(main.stdout).toMatchObject({ text: 'first\nlate\n', truncated: false })
    expect(worker.stdout).toEqual(main.stdout)
    expect(worker.stderr).toEqual(main.stderr)
    expect(worker.outcome).toEqual(main.outcome)
    expect(worker.elapsed).toBeLessThan(2_000)
  }, 20_000)

  it('worker path: rejects with the abort reason when aborted before the child starts and leaves no child', async () => {
    const root = await freshRoot()
    const pidFile = join(root, 'aborted.pid')
    const controller = new AbortController()
    const reason = new Error('cancel before start')
    const pool = await workerPool()
    const handle = spawnSubprocess(
      spec(`echo $$ > ${pidFile}; exec sleep 60`, { signal: controller.signal, graceMs: 200 }),
      { workerPool: pool },
    )
    controller.abort(reason)
    await expect(handle.done).rejects.toBe(reason)
    let pid: number | undefined
    try {
      pid = Number(await waitForFile(pidFile, 300))
    } catch (_error) {
      // The child was killed before writing its pid file.
    }
    if (pid !== undefined && Number.isSafeInteger(pid) && pid > 0) await waitGone(pid, 1_000)
  })

  it.each(['main', 'worker'] as const)('%s path: escalates to SIGKILL after grace', async (mode) => {
    const handle = await spawnPath(mode, "trap '' TERM; echo ready; while :; do sleep 60 & wait $!; done", { graceMs: 150 })
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && !handle.collected.stdout!.readFrom(0).text.includes('ready')) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    handle.terminate()
    const outcome = await handle.done
    expect(outcome.signal).toBe('SIGKILL')
  })

  it.each(['main', 'worker'] as const)('%s path: host-exit termination kills the group immediately', async (mode) => {
    const root = await freshRoot()
    const pidFile = join(root, 'host-exit.pid')
    const handle = await spawnPath(mode, `echo $$ > ${pidFile}; exec sleep 60`, { graceMs: 60_000 })
    const pid = Number(await waitForFile(pidFile))
    handle.terminateForHostExit()
    const outcome = await handle.done
    expect(outcome.signal).toBe('SIGKILL')
    await waitGone(pid)
  })

  it.each(['main', 'worker'] as const)('%s path: spills collected output identically', async (mode) => {
    const handle = await spawnPath(mode, 'for i in $(seq 1 200); do printf "line-%04d\\n" $i; done', {
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 500, spill: { maxBytes: 10_000 } },
        stderr: { maxBytes: 500, spill: { maxBytes: 10_000 } },
      },
    })
    const result = await finish(handle)
    expect(result.exitCode).toBe(0)
    expect(result.stdout.truncated).toBe(true)
    expect(result.stdout.text).toContain('line-0194')
    expect(result.stdout.spillPath).toBeDefined()
    expect(await readFile(result.stdout.spillPath!, 'utf8')).toContain('line-0001')
  })

  it('falls back to the main-thread spawn with one warning when the worker cannot start', async () => {
    const failure = Object.assign(new Error('worker entry could not be loaded'), { name: 'WorkerPoolError', startup: true })
    const failing: SpawnWorkerStream = {
      stream<Item>(): AsyncIterable<readonly Item[]> {
        return (async function* fail(): AsyncGenerator<readonly Item[], void, void> {
          throw failure
        })()
      },
    }
    const fallback = vi.fn()
    const handle = spawnSubprocess(spec('echo fallback-ok'), { workerPool: failing, onWorkerFallback: fallback })
    const result = await finish(handle)
    expect(result.exitCode).toBe(0)
    expect(result.stdout.text).toBe('fallback-ok\n')
    expect(fallback).toHaveBeenCalledOnce()
    expect(fallback).toHaveBeenCalledWith(expect.stringContaining('worker entry could not be loaded'))
  })

  it('propagates a worker failure after the child started and kills the whole group', async () => {
    const root = await freshRoot()
    const pidFile = join(root, 'leader.pid')
    const childFile = join(root, 'descendant.pid')
    const failure = new Error('worker crashed while streaming')
    const pool = await workerPool()
    const crashing: SpawnWorkerStream = {
      async *stream<Item>(
        handler: string,
        input: unknown,
        options?: SpawnWorkerStreamOptions,
      ): AsyncGenerator<readonly Item[], void, void> {
        // Keep the real stream open so the child stays alive, then fail the way a pool timeout would.
        for await (const batch of pool.stream<Item>(handler, input, options)) {
          yield batch
          const pid = Number(await waitForFile(childFile))
          expect(Number.isSafeInteger(pid)).toBe(true)
          throw failure
        }
      },
    }
    const handle = spawnSubprocess(
      spec(`echo $$ > ${pidFile}; sleep 60 & echo $! > ${childFile}; wait`, { graceMs: 200 }),
      { workerPool: crashing, onWorkerFallback: () => {} },
    )
    await expect(handle.done).rejects.toBe(failure)
    const leader = Number(await waitForFile(pidFile))
    const descendant = Number(await waitForFile(childFile))
    await waitGone(descendant)
    expect(await processState(descendant)).toBeUndefined()
    // The leader was created by a worker thread that the failed stream terminated; it may stay
    // defunct until the Host exits, so only its absence of a live state is asserted.
    const leaderState = await processState(leader)
    expect(leaderState === undefined || leaderState.startsWith('Z')).toBe(true)
    // macOS reports a group whose only member is a defunct leader as present (EPERM), so the range wait
    // stays pending until the host exits (documented in the subprocess-local README). Linux reads
    // /proc, treats a zombie as gone, and resolves the wait. A wait with a signal still ends on abort.
    if (leaderState !== undefined && process.platform === 'darwin') {
      await expect(handle.waitForExit(AbortSignal.timeout(300))).resolves.toBe(false)
    }
    if (process.platform === 'linux') {
      await expect(handle.waitForExit(AbortSignal.timeout(3_000))).resolves.toBe(true)
    }
  }, 20_000)

  it('worker path: a provider-initiated stop ends the group and reaps the leader before the stream is aborted', async () => {
    const root = await freshRoot()
    const pidFile = join(root, 'leader.pid')
    const childFile = join(root, 'descendant.pid')
    const pool = await workerPool()
    const order: string[] = []
    const observed: SpawnWorkerStream = {
      async *stream<Item>(
        handler: string,
        input: unknown,
        options?: SpawnWorkerStreamOptions,
      ): AsyncGenerator<readonly Item[], void, void> {
        options?.signal?.addEventListener('abort', () => { order.push('stream-abort') }, { once: true })
        for await (const batch of pool.stream<Item>(handler, input, options)) {
          for (const item of batch) order.push(`item:${(item as { kind: string }).kind}`)
          yield batch
        }
      },
    }
    const controller = new AbortController()
    const handle = spawnSubprocess(
      spec(`echo $$ > ${pidFile}; sleep 60 & echo $! > ${childFile}; wait`, { graceMs: 1_000, signal: controller.signal }),
      { workerPool: observed, onWorkerFallback: () => {} },
    )
    const leader = Number(await waitForFile(pidFile))
    const descendant = Number(await waitForFile(childFile))
    controller.abort(new Error('stop'))
    await expect(handle.done).resolves.toMatchObject({ signal: 'SIGTERM' })
    await expect(handle.waitForExit()).resolves.toBe(true)
    await waitGone(descendant)
    expect(await processState(descendant)).toBeUndefined()
    expect(await processState(leader)).toBeUndefined()
    expect(order.indexOf('item:exit')).toBeGreaterThan(-1)
    // The stream ends by itself after the leader's exit item; an abort, if any, never precedes it.
    const abortAt = order.indexOf('stream-abort')
    expect(abortAt === -1 || abortAt > order.indexOf('item:exit')).toBe(true)
  }, 20_000)

  it('reports the missing worker pool through the fallback reporter without changing the result', async () => {
    const fallback = vi.fn()
    const handle = spawnSubprocess(spec('echo main-ok'), { onWorkerFallback: fallback })
    const result = await finish(handle)
    expect(result.stdout.text).toBe('main-ok\n')
    expect(fallback).toHaveBeenCalledWith('worker pool service is not mounted')
  })
  it('worker path: a command outliving the pool call timeout finishes with the main-thread result', async () => {
    const command = 'echo start; sleep 3; echo end'
    const main = await finish(spawnSubprocess(spec(command)))
    const pool = await workerPool(1_000)
    const worker = await finish(spawnSubprocess(spec(command), { workerPool: pool, onWorkerFallback: () => {} }))
    expect(main).toMatchObject({ exitCode: 0, stdout: { text: 'start\nend\n' } })
    expect(worker).toEqual(main)
  }, 20_000)

  it('worker path: passes an explicit stream timeout so the pool default cannot end the command', async () => {
    const seen: (number | undefined)[] = []
    const pool = await workerPool()
    const recording: SpawnWorkerStream = {
      stream<Item>(handler: string, input: unknown, options?: SpawnWorkerStreamOptions) {
        seen.push(options?.timeoutMs)
        return pool.stream<Item>(handler, input, options)
      },
    }
    const result = await finish(spawnSubprocess(spec('echo ok'), { workerPool: recording, onWorkerFallback: () => {} }))
    expect(result.exitCode).toBe(0)
    expect(seen).toEqual([MAX_TIMER_DELAY_MS])
  })
})
