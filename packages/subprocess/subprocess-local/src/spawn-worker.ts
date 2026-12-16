/**
 * Worker-pool handler that starts one detached child process with production
 * spawn options and streams its startup, output chunks, and exit outcome.
 * @module dsh-subprocess-local/spawn-worker
 */

import { spawn, type ChildProcess } from 'node:child_process'

/** Request for one worker-thread child start. */
export interface SpawnWorkerRequest {
  /** Program path or bare command name. */
  readonly program: string
  /** Program arguments. */
  readonly args: readonly string[]
  /** Working directory for the child. */
  readonly cwd: string
  /** Complete child environment. */
  readonly env: NodeJS.ProcessEnv
  /** Batch standard input to write and close; omitted ignores stdin. */
  readonly stdin?: string | undefined
}

/** One event streamed from the child-start worker. */
export type SpawnWorkerItem =
  | { readonly kind: 'started'; readonly pid: number }
  | { readonly kind: 'stdout'; readonly data: Uint8Array }
  | { readonly kind: 'stderr'; readonly data: Uint8Array }
  | { readonly kind: 'exit'; readonly exitCode: number | null; readonly signal: NodeJS.Signals | null }

interface SpawnState {
  spawnSeen: boolean
  closed: boolean
  exitSeen: boolean
  failed: Error | undefined
}

function throwIfFailed(state: SpawnState): void {
  const failed = state.failed
  if (failed !== undefined) throw failed
}

/**
 * Start one detached child and stream its pid, output chunks, and exit outcome.
 * The exit item is emitted on the child's `exit` event, before stdio may close;
 * output chunks continue until the child's stdio closes or the stream is cancelled.
 * @param input - program, arguments, working directory, environment, and optional stdin data.
 * @returns streamed start, output, and exit items.
 */
export async function* spawnProcess(input: SpawnWorkerRequest): AsyncGenerator<SpawnWorkerItem, void, void> {
  const child: ChildProcess = spawn(input.program, [...input.args], {
    cwd: input.cwd,
    env: input.env,
    stdio: [input.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: process.platform === 'win32',
  })
  const pending: SpawnWorkerItem[] = []
  const state: SpawnState = { spawnSeen: child.pid !== undefined, closed: false, exitSeen: false, failed: undefined }
  let wake: (() => void) | undefined
  const push = (item: SpawnWorkerItem): void => {
    pending.push(item)
    wake?.()
    wake = undefined
  }
  child.stdout?.on('data', (chunk: Buffer) => { push({ kind: 'stdout', data: Uint8Array.from(chunk) }) })
  child.stderr?.on('data', (chunk: Buffer) => { push({ kind: 'stderr', data: Uint8Array.from(chunk) }) })
  child.once('spawn', () => { state.spawnSeen = true; wake?.(); wake = undefined })
  child.once('exit', (code, termSignal) => {
    state.exitSeen = true
    push({ kind: 'exit', exitCode: code, signal: termSignal })
  })
  child.once('close', () => {
    state.closed = true
    wake?.()
    wake = undefined
  })
  child.once('error', (error: Error) => {
    state.failed = error
    state.closed = true
    wake?.()
    wake = undefined
  })
  if (input.stdin !== undefined && child.stdin !== null) {
    child.stdin.on('error', () => { /* best-effort stdin; outcome rides on exit */ })
    child.stdin.end(input.stdin)
  }
  try {
    while (!state.spawnSeen && !state.closed) {
      await new Promise<void>((resolve) => { wake = resolve })
    }
    throwIfFailed(state)
    const pid = child.pid
    if (pid === undefined) throw new Error('spawn worker did not publish a child pid')
    yield { kind: 'started', pid }
    while (true) {
      const next = pending.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      if (state.closed) break
      await new Promise<void>((resolve) => { wake = resolve })
    }
    if (!state.exitSeen) throwIfFailed(state)
  } finally {
    if (!state.closed && !state.exitSeen) child.kill('SIGKILL')
  }
}
