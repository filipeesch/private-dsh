import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '../src/index.ts'

const suite = process.platform === 'win32' ? describe.skip : describe

async function composition(): Promise<{ ctx: Context; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-subprocess-composition-'))
  const ctx = new Context()
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, "- name: 'cordis:subprocessLocal'\n")
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include, subprocessLocal: LocalSubprocessRuntime })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  return { ctx, root }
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

async function waitForPidFile(path: string, timeoutMs = 5_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const raw = await readFile(path, 'utf8').catch(() => '')
    const pid = Number(raw.trim())
    if (Number.isSafeInteger(pid) && pid > 0) return pid
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`pid file ${path} was not written after ${timeoutMs}ms`)
}

function childSpec(root: string, command: string, graceMs = 3_000): SubprocessSpawnSpec {
  return {
    argv: ['bash', '-c', command],
    cwd: root,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 10_000 },
      stderr: { maxBytes: 10_000 },
    },
    graceMs,
  }
}

suite('subprocess-local through a real cordis.yml Loader composition', () => {
  it('keeps waitForExit pending for a surviving descendant, honors abort, and resolves after it exits', async () => {
    const { ctx, root } = await composition()
    const pidFile = join(root, 'descendant.pid')
    const pidHolder: { value: number | undefined } = { value: undefined }
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      const pid = pidHolder.value
      if (pid !== undefined) {
        try { process.kill(pid, 'SIGKILL') } catch (_error) { /* Descendant already exited. */ }
      }
      await rm(root, { recursive: true, force: true })
    })

    const handle = ctx.subprocess.spawn(childSpec(root,
      `bash -c 'echo $$ > ${pidFile}; exec sleep 30' >/dev/null 2>&1 & disown; exit 0`))
    await handle.done
    const pid = await waitForPidFile(pidFile)
    pidHolder.value = pid
    expect(() => process.kill(pid, 0)).not.toThrow()

    // The leader settled while the descendant keeps the managed range alive.
    await expect(handle.waitForExit(AbortSignal.timeout(60))).resolves.toBe(false)

    process.kill(pid, 'SIGKILL')
    await waitGone(pid)
    await expect(handle.waitForExit()).resolves.toBe(true)
  })

  it('kills a TERM-ignoring child after its grace period during provider disposal', async () => {
    const { ctx, root } = await composition()
    const pidFile = join(root, 'term-ignoring.pid')
    const pidHolder: { value: number | undefined } = { value: undefined }
    onTestFinished(async () => {
      await ctx.fiber.dispose().catch(() => {})
      const pid = pidHolder.value
      if (pid !== undefined) {
        try { process.kill(pid, 'SIGKILL') } catch (_error) { /* Already killed by disposal. */ }
      }
      await rm(root, { recursive: true, force: true })
    })

    ctx.subprocess.spawn(childSpec(root, `trap '' TERM; echo $$ > ${pidFile}; sleep 60`, 150))
    const pid = await waitForPidFile(pidFile)
    pidHolder.value = pid
    expect(() => process.kill(pid, 0)).not.toThrow()
    const started = Date.now()
    await ctx.fiber.dispose()
    expect(Date.now() - started).toBeGreaterThanOrEqual(100)
    await waitGone(pid)
  })
})
