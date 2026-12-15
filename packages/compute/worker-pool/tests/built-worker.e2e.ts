import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { describe, expect, it } from 'vitest'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const built = existsSync(join(packageRoot, 'lib', 'index.js'))

describe.skipIf(!built)('built worker pool (plain node)', () => {
  it('runs a separately bundled worker module without a TypeScript loader', async () => {
    const sample = new URL('./fixtures/sample-worker.mjs', import.meta.url).href
    const entry = new URL('../lib/index.js', import.meta.url).href
    const script = `
      import { Context } from '@deepseek-ai/cordis'
      import WorkerPoolService from ${JSON.stringify(entry)}
      const ctx = new Context()
      await ctx.plugin(WorkerPoolService)
      const pool = ctx.workerPool.pool({ name: 'built', entry: ${JSON.stringify(sample)}, idleTimeoutMs: 1000 })
      const sum = await pool.run('sumBatch', { numbers: [1, 2, 3, 4] })
      const batches = []
      for await (const batch of pool.stream('countdown', { from: 5 }, { batchSize: 2 })) batches.push([...batch])
      await ctx.fiber.dispose()
      console.log(JSON.stringify({ sum, batches }))
    `
    const { exitCode, stdout, stderr, timedOut, signal } = await execa(
      process.execPath,
      ['--input-type=module', '-e', script],
      {
        cwd: packageRoot,
        env: { NODE_PATH: undefined, NODE_OPTIONS: undefined, TSX_TSCONFIG_PATH: undefined },
        stdin: 'ignore',
        timeout: 30_000,
        killSignal: 'SIGKILL',
        reject: false,
      },
    )
    expect(timedOut).toBe(false)
    expect(signal).toBeUndefined()
    expect(exitCode, `stderr:\n${stderr}`).toBe(0)
    expect(JSON.parse(stdout.trim())).toEqual({ sum: 10, batches: [[5, 4], [3, 2], [1]] })
  })
})
