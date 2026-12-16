/**
 * Process plumbing for the local subprocess service: ordinary process launch
 * with per-stream stdio dispositions, tail-keep collection with spill
 * files, provider-owned range signalling, and common termination scheduling.
 * POSIX owners stage TERM before KILL; Windows owners terminate immediately.
 * This layer reacts to an abort signal; callers own deadlines, teardown
 * ladders, and cause classification.
 * @module dsh-subprocess-local/spawn
 */

import { type ChildProcess, type SpawnOptions, spawn, spawnSync } from 'node:child_process'
import { PassThrough, type Readable } from 'node:stream'
import { scrubbedParentEnv, SubprocessError } from '@deepseek-ai/dsh-subprocess'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type {
  SubprocessCollect,
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessOutputMode,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import type { BoundProcessOwner, ManagedProcessLaunch } from './managed-owner.ts'
import { waitWithAbort } from './managed-owner.ts'
import { controlEnvironment, controlPipe } from './control-spawn.ts'
import { SUBPROCESS_CONTROL_FD } from '@deepseek-ai/dsh-subprocess/control'
import { linuxProcessGroupLiveMember } from './process-inspector.ts'
import { ExitSweeper } from './exit-sweeper.ts'
import type { SpawnWorkerItem, SpawnWorkerRequest } from './spawn-worker.ts'
import { OutputCollector, prepareManagedProcessBinding, type SpillFailureReporter } from './output.ts'

type SpawnProcess = (
  program: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

/**
 * Build a child environment: explicit caller entries override the scrubbed
 * parent base using the target platform's environment-key semantics. A string
 * deliberately restores or overrides an entry; an explicit `undefined`
 * tombstone removes an ordinary ambient entry.
 * @param extra - explicit caller entries and tombstones, merged after the scrub.
 * @returns the environment to hand to `spawn` for the child process.
 */
export function childEnv(extra?: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const env = scrubbedParentEnv()
  if (process.platform !== 'win32') return { ...env, ...extra }
  let entries: [string, string | undefined][] = Object.entries(env)
  for (const [key, value] of Object.entries(extra ?? {})) {
    const normalized = key.toUpperCase()
    entries = entries.filter(([inherited]) => inherited.toUpperCase() !== normalized)
    entries.push([key, value])
  }
  return Object.fromEntries(entries)
}

/** Injectable process, spill, and platform operations. */
export interface SpawnInternals {
  /** Process spawner (defaults to `node:child_process` `spawn`). */
  spawn?: SpawnProcess
  /** Directory for spill files (defaults to the OS temp dir). */
  spillDir?: string
  /** Receives spill open/write failures; the runtime supplies its plugin logger, bare callers get a stderr line. */
  onSpillFailure?: SpillFailureReporter
  /** Windows tree-termination runner (defaults to `taskkill /PID <pid> /T /F`). */
  taskkill?: (pid: number) => void
  /** Host platform override for signalling decisions. */
  platform?: NodeJS.Platform
  /** Linux process-group live-member probe (defaults to `/proc` inspection); receives the member PID it last returned. */
  linuxProcessGroupLiveMember?: (processGroupId: number, knownMember: number | undefined) => number | false | undefined
  /** Shared exit sweeper owned by the subprocess provider; bare callers get a per-spawn sweeper. */
  sweeper?: ExitSweeper
  /** Optional worker pool instance used for collected-output POSIX fallback spawns. */
  workerPool?: SpawnWorkerStream | undefined
  /** Reports one worker-spawn fallback warning; the provider latches it per provider. */
  onWorkerFallback?: ((reason: string) => void) | undefined
  /**
   * Claim one of the provider's spawn workers for one spawn. Returns undefined
   * when every worker is already occupied by a still-running child, so the caller
   * launches on the main thread instead of queueing behind those children.
   */
  acquireWorker?: (() => (() => void) | undefined) | undefined
}

/** Per-call stream options of the worker pool that this provider uses. */
export interface SpawnWorkerStreamOptions {
  /** Cancels a queued or running stream. */
  readonly signal?: AbortSignal
  /** Maximum items per delivered batch. */
  readonly batchSize?: number
  /** Call timeout in milliseconds; overrides the pool's default call timeout. */
  readonly timeoutMs?: number
}

/** Structural view of one worker pool handled by this provider. */
export interface SpawnWorkerStream {
  /** Run one iterable handler on a worker and yield bounded batches. */
  stream<Item>(handler: string, input: unknown, options?: SpawnWorkerStreamOptions): AsyncIterable<readonly Item[]>
  /** Terminate this pool's workers. */
  dispose?(): Promise<void>
}


/**
 * Local-only synchronous final termination used by the owning service during
 * host exit and as the last fallback after failed normal disposal. It is
 * intentionally absent from the public subprocess seam.
 */
export interface LocalSubprocessHandle extends SubprocessHandle {
  /** Force-terminate the current tree synchronously without starting timers or waits. */
  terminateForHostExit(): void
}

/**
 * Send `sig` to a detached POSIX process group. Never throws: delivery races
 * process exit and may run in a timer callback, so failures are contained and
 * a missing pid is a no-op.
 * @param pid - the group leader's pid, when the spawn published one.
 * @param sig - the signal to deliver to the whole group.
 */
export function killGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (pid === undefined) return
  try {
    process.kill(-pid, sig)
  } catch {
    // Swallow: see contract above.
  }
}

/**
 * Terminate one Windows process tree with `taskkill /T /F`. Contained like
 * POSIX group signalling — delivery races tree exit, so an absent tree, a
 * nonzero status, or a missing taskkill binary must not break idempotent
 * teardown.
 * @param pid - root process id, when the spawn published one.
 */
export function taskkillProcessTree(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return
  // Outcome deliberately unchecked: an already-absent tree (status 128), exit
  // races, and a missing taskkill binary (spawnSync reports, never throws) are
  // as tolerable here as ESRCH is for a POSIX group signal.
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
  })
}

/**
 * Signal a detached process tree with platform-correct semantics: POSIX
 * signals the negative process-group id and falls back to the direct child
 * when the group is gone; Windows terminates the tree via taskkill (any
 * signal value force-terminates — Node maps signals to TerminateProcess).
 */
function signalTree(
  platform: NodeJS.Platform,
  pid: number | undefined,
  sig: NodeJS.Signals,
  child: ChildProcess,
  taskkill: (pid: number) => void,
): void {
  /* v8 ignore next -- kill/terminate gate on treeAlive(), which is false without a pid; this guard protects direct callers only. */
  if (pid === undefined) return
  if (platform === 'win32') {
    taskkill(pid)
    return
  }
  try {
    process.kill(-pid, sig)
  } catch {
    /* v8 ignore start -- the fallback needs a live child whose group signal fails
       (EPERM-style), which POSIX CI cannot stage; the swallow keeps teardown idempotent. */
    try {
      child.kill(sig)
    } catch {
      // The direct child already exited; teardown remains idempotent.
    }
    /* v8 ignore stop */
  }
}

/**
 * Validate the synchronous portion of one ordinary spawn request.
 * @param spec - exact target request.
 * @throws when grace, cancellation, or argv is invalid before launch.
 */
export function validateSubprocessSpec(spec: SubprocessSpawnSpec): void {
  if (!Number.isFinite(spec.graceMs) || spec.graceMs <= 0 || spec.graceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`subprocess graceMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (spec.signal?.aborted) {
    let reason = 'aborted'
    try {
      reason = String(spec.signal.reason ?? reason)
    } catch {
      // Arbitrary caller-owned reasons cannot escape the stable Error boundary.
    }
    // Named as a cancellation so the tool registry classifies it as the caller's abort.
    const error = new Error(`aborted before spawn: ${reason}`)
    error.name = 'AbortError'
    throw error
  }
  const [program] = spec.argv
  if (program === undefined || program.length === 0) {
    throw new SubprocessError('invalid argv: expected a non-empty program name at argv[0]', 'SUBPROCESS_INVALID_ARGV')
  }
}

function directChildResult(child: ChildProcess): Promise<SubprocessOutcome> {
  return new Promise((resolve, reject) => {
    let completed = false
    child.once('error', (error) => {
      /* v8 ignore next -- ChildProcess may report a later operational error after its
         terminal exit event; the first terminal event owns the result. */
      if (completed) return
      completed = true
      reject(error)
    })
    child.once('exit', (exitCode, signal) => {
      /* v8 ignore next -- a spawn/kill error may be followed by exit; a Promise can publish only the first terminal event. */
      if (completed) return
      completed = true
      resolve({ exitCode, signal })
    })
  })
}

function observeDirect(direct: Promise<SubprocessOutcome>): { settled: Promise<void>; isSettled: () => boolean } {
  let isSettled = false
  const settled = new Promise<void>((resolve) => {
    const settle = (): void => {
      isSettled = true
      resolve()
    }
    void direct.then(settle, settle)
  })
  return { settled, isSettled: () => isSettled }
}

/**
 * Probe a process group with signal 0. The call throws an `ErrnoException` when the group is
 * absent (ESRCH), which is the common outcome of every sweep. Capturing that exception's stack
 * is about three quarters of the per-probe time, so `Error.stackTraceLimit` is zero for the
 * one synchronous `process.kill` call and restored before any other code runs.
 */
function probeGroup(
  platform: NodeJS.Platform,
  pid: number,
  linuxGroupLiveMember: (processGroupId: number, knownMember: number | undefined) => number | false | undefined,
  liveMember: { value: number | undefined },
  fallback: () => boolean,
): boolean {
  const stackTraceLimit = Error.stackTraceLimit
  Error.stackTraceLimit = 0
  try {
    process.kill(-pid, 0)
    Error.stackTraceLimit = stackTraceLimit
    if (platform === 'linux') {
      const member = linuxGroupLiveMember(pid, liveMember.value)
      if (member === false) return false
      if (member !== undefined) liveMember.value = member
    }
    return true
  } catch (error) {
    Error.stackTraceLimit = stackTraceLimit
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    /* v8 ignore start -- EPERM and non-POSIX negative-pid failures are platform defenses. */
    if (code === 'EPERM') return true
    return fallback()
    /* v8 ignore stop */
  }
}

function ownerWaitForExit(
  state: { stopped: boolean },
  directSettlement: Promise<void>,
  alive: () => boolean,
  sweeper: ExitSweeper,
): () => Promise<void> {
  let observation: Promise<void> | undefined
  return async () => {
    /* v8 ignore next -- bindManagedProcess memoizes this owner wait; the guard only
       protects direct internal re-entry after signal() observed absence. */
    if (state.stopped) return
    observation ??= (async () => {
      await directSettlement
      if (state.stopped) return
      if (!alive()) {
        state.stopped = true
        return
      }
      await sweeper.observe(alive)
      state.stopped = true
    })()
    await observation
  }
}

function fallbackOwner(
  platform: NodeJS.Platform,
  pid: number | undefined,
  child: ChildProcess,
  taskkill: (pid: number) => void,
  linuxGroupLiveMember: (processGroupId: number, knownMember: number | undefined) => number | false | undefined,
  direct: Promise<SubprocessOutcome>,
  sweeper: ExitSweeper,
): BoundProcessOwner {
  const state = { stopped: false }
  const directExit = observeDirect(direct)
  const liveMember: { value: number | undefined } = { value: undefined }

  const alive = (): boolean => {
    if (state.stopped || pid === undefined) return false
    if (platform === 'win32') return child.exitCode === null && child.signalCode === null
    // A live leader guarantees its process group exists; probing before the
    // direct child settles only occupies the main thread.
    if (!directExit.isSettled()) return true
    return probeGroup(platform, pid, linuxGroupLiveMember, liveMember, () => child.exitCode === null && child.signalCode === null)
  }

  return {
    signal: (signal) => {
      if (!alive()) {
        state.stopped = true
        sweeper.sweepNow()
        return
      }
      signalTree(platform, pid, signal, child, taskkill)
      sweeper.sweepNow()
    },
    waitForExit: ownerWaitForExit(state, directExit.settled, alive, sweeper),
    terminateForHostExit: () => {
      if (state.stopped) return
      signalTree(platform, pid, 'SIGKILL', child, taskkill)
      sweeper.sweepNow()
    },
  }
}

/**
 * Bind platform launch facts to the existing stdio, outcome, abort, and termination lifecycle.
 * @param spec - fully resolved argv, cwd, stdio, grace, cancellation, environment.
 * @param launch - platform streams, direct outcome, and managed-range owner.
 * @param internals - spill-directory override and spill failure reporter.
 * @returns live subprocess handle.
 */
export function bindManagedProcess(
  spec: SubprocessSpawnSpec,
  launch: ManagedProcessLaunch,
  internals: Pick<SpawnInternals, 'spillDir' | 'onSpillFailure'> = {},
): LocalSubprocessHandle {
  const { spillDir, onSpillFailure } = prepareManagedProcessBinding(internals)
  const { stdin, stdout, stderr } = launch

  const isCollect = (mode: SubprocessOutputMode): mode is SubprocessCollect =>
    mode !== 'pipe' && mode !== 'inherit'
  const outMode = spec.stdio.stdout
  const errMode = spec.stdio.stderr
  const stdinMode = spec.stdio.stdin

  const collectStream = (mode: SubprocessOutputMode, stream: Readable | null, label: string): OutputCollector | undefined => {
    if (!isCollect(mode) || stream === null) return undefined
    const collector = new OutputCollector(
      mode.maxBytes,
      label,
      mode.spill === undefined ? undefined : { maxBytes: mode.spill.maxBytes, dir: spillDir, onFailure: onSpillFailure },
    )
    stream.on('data', (chunk: Buffer) => { collector.push(chunk) })
    return collector
  }
  const stdoutCollector = collectStream(outMode, stdout, 'stdout')
  const stderrCollector = collectStream(errMode, stderr, 'stderr')
  const observeOutputStream = (mode: SubprocessOutputMode, stream: Readable | null): Promise<void> | undefined => {
    if (mode === 'inherit' || stream === null || stream.readableEnded || stream.destroyed) return undefined
    return new Promise((resolve) => {
      const settle = (): void => {
        stream.off('end', settle)
        stream.off('close', settle)
        stream.off('error', settle)
        resolve()
      }
      stream.once('end', settle)
      stream.once('close', settle)
      stream.once('error', settle)
    })
  }
  const stdoutClosed = observeOutputStream(outMode, stdout)
  const stderrClosed = observeOutputStream(errMode, stderr)
  const outputStreamsClosed = Promise.all([stdoutClosed, stderrClosed])
  const stopCollectors = (): void => {
    if (stdoutCollector !== undefined) stdout?.destroy()
    if (stderrCollector !== undefined) stderr?.destroy()
    stdoutCollector?.seal()
    stderrCollector?.seal()
  }

  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let terminationStarted = false
  let rangeExitObserved = false
  let rangeExitObservation: Promise<void> | undefined
  let settled = false

  const scheduleOwnerCleanup = (): boolean => {
    if (launch.owner.cleanup === undefined) return false
    queueMicrotask(() => { void done.finally(() => { launch.owner.cleanup?.() }).catch(() => {}) })
    return true
  }

  /**
   * Start or reuse the handle's managed-range exit observer. A failed read
   * before direct settlement can be retried. Once direct settlement permits
   * cleanup, retain a failed observation because removing its private evidence
   * must not turn a later wait into a false success. The first confirmed
   * absence is the permanent no-more-signals boundary and cancels pending
   * escalation before stale identity can be used.
   */
  const observeRangeExit = (): Promise<void> => {
    rangeExitObservation ??= (async () => {
      await launch.owner.waitForExit()
      rangeExitObserved = true
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      graceTimer = undefined
      spec.signal?.removeEventListener('abort', onAbort)
      scheduleOwnerCleanup()
    })().catch((error: unknown) => {
      if (!settled || !scheduleOwnerCleanup()) rangeExitObservation = undefined
      throw error
    })
    return rangeExitObservation
  }

  const kill = (sig: 'SIGTERM' | 'SIGKILL', cancellationReason?: unknown): void => {
    if (rangeExitObserved) return
    launch.owner.signal(sig, cancellationReason)
  }

  const terminateWithReason = (cancellationReason: unknown): void => {
    if (rangeExitObserved || terminationStarted) return
    terminationStarted = true
    // Keep the shared observation rejection available to waitForExit() without
    // leaking an unhandled rejection when a caller only invokes terminate().
    void observeRangeExit().catch(() => {})
    kill('SIGTERM', cancellationReason)
    graceTimer = setTimeout(() => {
      graceTimer = undefined
      kill('SIGKILL')
    }, spec.graceMs)
  }

  const terminate = (): void => {
    terminateWithReason(new Error('subprocess terminated before target start'))
  }

  const terminateForHostExit = (): void => {
    launch.owner.terminateForHostExit()
  }

  // The caller owns timeout classification; this layer only reacts to abort.
  const onAbort = (): void => { terminateWithReason(spec.signal?.reason) }
  spec.signal?.addEventListener('abort', onAbort, { once: true })

  // Batch stdin is written and closed up front; process exit and captured
  // output remain authoritative, so write errors (EPIPE) are best-effort.
  if (typeof stdinMode === 'object' && stdin !== null) {
    stdin.on('error', () => { /* stdin write is best-effort; outcome rides on exit/output. */ })
    stdin.end(stdinMode.data)
  }

  const done = new Promise<SubprocessOutcome>((resolve, reject) => {
    let pipeDrainTimer: ReturnType<typeof setTimeout> | undefined
    const settle = (outcome: SubprocessOutcome): void => {
      if (settled) return
      settled = true
      // Only harness-collected pipes are force-closed at the drain boundary;
      // a 'pipe'-mode stream belongs to the caller and closes with the child.
      stopCollectors()
      cleanup()
      resolve(outcome)
    }
    const fail = (error: unknown): void => {
      settled = true
      terminate()
      stopCollectors()
      cleanup()
      // Preserve the exact parent-local AbortSignal reason, including null or undefined.
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Exact cancellation reason is the contract.
      reject(error)
    }
    launch.direct.then((outcome) => {
      if (stdoutClosed === undefined && stderrClosed === undefined) {
        settle(outcome)
        return
      }
      pipeDrainTimer = setTimeout(() => { settle(outcome) }, spec.graceMs)
      void outputStreamsClosed.then(() => { settle(outcome) })
    }, fail)
    function cleanup(): void {
      // graceTimer deliberately NOT cleared: forced termination must still
      // reach range survivors after the spawned command settles.
      if (pipeDrainTimer !== undefined) clearTimeout(pipeDrainTimer)
    }
  })

  const waitForExit = async (signal?: AbortSignal): Promise<boolean> => {
    if (rangeExitObserved) return true
    return waitWithAbort(observeRangeExit(), signal)
  }

  return {
    /* v8 ignore start -- pipe-mode streams exist on every conforming launch;
       the null-coalesces guard an internal adapter defect only. */
    stdin: stdinMode === 'pipe' ? stdin ?? undefined : undefined,
    stdout: outMode === 'pipe' ? stdout ?? undefined : undefined,
    stderr: errMode === 'pipe' ? stderr ?? undefined : undefined,
    control: launch.control,
    /* v8 ignore stop */
    collected: {
      ...stdoutCollector !== undefined ? { stdout: stdoutCollector } : {},
      ...stderrCollector !== undefined ? { stderr: stderrCollector } : {},
    },
    done,
    terminate,
    terminateForHostExit,
    waitForExit,
  }
}

interface WorkerOwner extends BoundProcessOwner {
  setPid(pid: number): void
}

function workerOwner(
  platform: NodeJS.Platform,
  sweeper: ExitSweeper,
  direct: Promise<SubprocessOutcome>,
  linuxGroupLiveMember: (processGroupId: number, knownMember: number | undefined) => number | false | undefined,
): WorkerOwner {
  const state = { stopped: false }
  const directExit = observeDirect(direct)
  const liveMember: { value: number | undefined } = { value: undefined }
  let pid: number | undefined
  let pendingSignal: 'SIGTERM' | 'SIGKILL' | undefined
  const alive = (): boolean => {
    if (state.stopped) return false
    if (pid === undefined) return !directExit.isSettled()
    if (!directExit.isSettled()) return true
    return probeGroup(platform, pid, linuxGroupLiveMember, liveMember, () => !directExit.isSettled())
  }
  const send = (signal: 'SIGTERM' | 'SIGKILL'): void => {
    if (pid === undefined) {
      if (pendingSignal !== 'SIGKILL') pendingSignal = signal
      return
    }
    killGroup(pid, signal)
  }
  return {
    setPid(nextPid: number): void {
      if (pid !== undefined) return
      pid = nextPid
      if (pendingSignal !== undefined) {
        const signal = pendingSignal
        pendingSignal = undefined
        killGroup(pid, signal)
      }
    },
    signal: (signal) => {
      if (state.stopped) return
      if (pid === undefined) {
        send(signal)
        return
      }
      if (!alive()) {
        state.stopped = true
        sweeper.sweepNow()
        return
      }
      send(signal)
      sweeper.sweepNow()
    },
    waitForExit: ownerWaitForExit(state, directExit.settled, alive, sweeper),
    terminateForHostExit: () => {
      if (state.stopped) return
      if (pid === undefined) {
        // The worker reports the pid through its stream. A synchronous host
        // exit can outrun that item, so this pending kill is delivered only if
        // setPid runs before the process exits; otherwise that narrow window
        // can leave the just-started child outside exit-time cleanup.
        pendingSignal = 'SIGKILL'
        return
      }
      killGroup(pid, 'SIGKILL')
      sweeper.sweepNow()
    },
  }
}

function isCollectMode(mode: SubprocessOutputMode): boolean {
  return mode !== 'pipe' && mode !== 'inherit'
}

/** Whether one POSIX fallback spawn can run in the worker thread. */
function eligibleForWorkerSpawn(spec: SubprocessSpawnSpec, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return false
  if (spec.stdio.control === 'pipe') return false
  if (spec.stdio.stdin !== 'ignore' && typeof spec.stdio.stdin !== 'object') return false
  return isCollectMode(spec.stdio.stdout) && isCollectMode(spec.stdio.stderr)
}

/**
 * Start one collected-output POSIX fallback child through the spawn worker.
 * The worker streams startup, output chunks, and exit; the crossing spec's
 * handle keeps collection, spill, termination, grace, and abort on the main
 * thread. A worker that cannot start falls back to a main-thread spawn once.
 */
function spawnWorkerSubprocess(
  spec: SubprocessSpawnSpec,
  internals: SpawnInternals,
  binding: ReturnType<typeof prepareManagedProcessBinding>,
  platform: NodeJS.Platform,
  sweeper: ExitSweeper,
): LocalSubprocessHandle {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const direct = Promise.withResolvers<SubprocessOutcome>()
  const owner = workerOwner(
    platform,
    sweeper,
    direct.promise,
    internals.linuxProcessGroupLiveMember ?? linuxProcessGroupLiveMember,
  )
  const handle = bindManagedProcess(spec, {
    stdin: null,
    stdout,
    stderr,
    direct: direct.promise,
    owner,
  }, binding)
  const [program, ...args] = spec.argv
  const env = controlEnvironment(childEnv(spec.env), spec.stdio.control)
  const request: SpawnWorkerRequest = {
    program: program as string,
    args,
    cwd: spec.cwd,
    env,
    ...typeof spec.stdio.stdin === 'object' ? { stdin: spec.stdio.stdin.data } : {},
  }
  const pool = internals.workerPool
  if (pool === undefined) {
    internals.onWorkerFallback?.('worker pool service is not mounted')
    startMainThreadFallback(spec, internals, platform, owner, stdout, stderr, direct, env)
    return handle
  }
  const release = internals.acquireWorker?.()
  if (internals.acquireWorker !== undefined && release === undefined) {
    // Every worker is streaming a still-running child (for example background
    // jobs). Running this spawn on the main thread avoids waiting behind those
    // children for a worker slot.
    startMainThreadFallback(spec, internals, platform, owner, stdout, stderr, direct, env)
    return handle
  }
  let released = false
  const releaseLease = (): void => {
    if (release === undefined || released) return
    released = true
    release()
  }
  const workerAbort = new AbortController()
  let workerStreamActive = true
  const releaseOnSettle = (): void => {
    if (workerStreamActive) workerAbort.abort()
    releaseLease()
  }
  void handle.done.then(releaseOnSettle, releaseOnSettle)
  void runWorkerSpawn(
    spec, internals, platform, owner, stdout, stderr, direct, pool, request, env,
    workerAbort.signal,
    () => { workerStreamActive = false },
  ).catch((error: unknown) => {
    stdout.destroy()
    stderr.destroy()
    direct.reject(error)
  }).finally(() => {
    workerStreamActive = false
    releaseLease()
  })
  return handle
}

interface AbortBeforeStart {
  aborted: boolean
  reason: unknown
}

async function runWorkerSpawn(
  spec: SubprocessSpawnSpec,
  internals: SpawnInternals,
  platform: NodeJS.Platform,
  owner: WorkerOwner,
  stdout: PassThrough,
  stderr: PassThrough,
  direct: PromiseWithResolvers<SubprocessOutcome>,
  pool: SpawnWorkerStream,
  request: SpawnWorkerRequest,
  env: NodeJS.ProcessEnv,
  workerSignal: AbortSignal,
  onStreamEnded: () => void,
): Promise<void> {
  let started = false
  const state = { settled: false }
  const abortBeforeStart: AbortBeforeStart = { aborted: false, reason: undefined }
  const onAbort = (): void => {
    if (!started) {
      abortBeforeStart.aborted = true
      abortBeforeStart.reason = spec.signal?.reason
    }
  }
  spec.signal?.addEventListener('abort', onAbort, { once: true })
  const detachAbort = (): void => { spec.signal?.removeEventListener('abort', onAbort) }
  const endStreams = (): void => {
    if (!stdout.destroyed && !stdout.writableEnded) stdout.end()
    if (!stderr.destroyed && !stderr.writableEnded) stderr.end()
  }
  const finishDirect = (settle: () => void): void => {
    if (state.settled) return
    state.settled = true
    detachAbort()
    settle()
  }
  const rejectDirect = (error: unknown): void => {
    finishDirect(() => { direct.reject(error) })
    endStreams()
  }
  try {
    // The command's lifetime belongs to the spec's signal, graceMs, and the caller's timeout.
    // The pool's default call timeout (60 s) would otherwise end a healthy command and
    // terminate the worker that owns the child, leaving the child unreaped.
    for await (const batch of pool.stream<SpawnWorkerItem>('spawnProcess', request, {
      batchSize: 1,
      signal: workerSignal,
      timeoutMs: MAX_TIMER_DELAY_MS,
    })) {
      for (const item of batch) {
        switch (item.kind) {
          case 'started':
            started = true
            owner.setPid(item.pid)
            if (abortBeforeStart.aborted) owner.signal('SIGKILL')
            break
          case 'stdout':
            if (!stdout.destroyed) stdout.write(Buffer.from(item.data))
            break
          case 'stderr':
            if (!stderr.destroyed) stderr.write(Buffer.from(item.data))
            break
          case 'exit':
            if (abortBeforeStart.aborted) {
              // Preserve the exact cancellation reason once no child survives.
              rejectDirect(abortBeforeStart.reason)
            } else {
              const outcome = { exitCode: item.exitCode, signal: item.signal }
              finishDirect(() => { direct.resolve(outcome) })
            }
            break
        }
      }
    }
  } catch (error: unknown) {
    if (state.settled) {
      endStreams()
      return
    }
    if (!started && abortBeforeStart.aborted) {
      rejectDirect(abortBeforeStart.reason)
      return
    }
    if (!started) {
      detachAbort()
      const reason = error instanceof Error ? error.message : String(error)
      internals.onWorkerFallback?.(reason)
      startMainThreadFallback(spec, internals, platform, owner, stdout, stderr, direct, env, () => { state.settled = true })
      return
    }
    // Rejecting `direct` makes the managed binding terminate the whole group (SIGTERM, then
    // SIGKILL after graceMs). The leader may stay defunct when its worker thread is gone.
    rejectDirect(error)
    return
  } finally {
    onStreamEnded()
  }
  if (!state.settled) {
    if (abortBeforeStart.aborted) {
      rejectDirect(abortBeforeStart.reason)
    } else if (!started) {
      detachAbort()
      internals.onWorkerFallback?.('spawn worker ended without reporting its child')
      startMainThreadFallback(spec, internals, platform, owner, stdout, stderr, direct, env, () => { state.settled = true })
    } else {
      rejectDirect(new Error('spawn worker ended without reporting an exit'))
    }
    return
  }
  endStreams()
}

function startMainThreadFallback(
  spec: SubprocessSpawnSpec,
  internals: SpawnInternals,
  platform: NodeJS.Platform,
  owner: WorkerOwner,
  stdout: PassThrough,
  stderr: PassThrough,
  direct: PromiseWithResolvers<SubprocessOutcome>,
  env: NodeJS.ProcessEnv,
  markSettled: () => void = () => {},
): void {
  const [program, ...args] = spec.argv
  const child = (internals.spawn ?? spawn)(program as string, args, {
    cwd: spec.cwd,
    env,
    stdio: [
      spec.stdio.stdin === 'ignore' ? 'ignore' : 'pipe',
      spec.stdio.stdout === 'inherit' ? 'inherit' : 'pipe',
      spec.stdio.stderr === 'inherit' ? 'inherit' : 'pipe',
    ],
    detached: platform !== 'win32',
    windowsHide: platform === 'win32',
  })
  if (child.pid !== undefined) owner.setPid(child.pid)
  child.stdout?.pipe(stdout)
  child.stderr?.pipe(stderr)
  if (typeof spec.stdio.stdin === 'object' && child.stdin !== null) {
    child.stdin.on('error', () => { /* stdin write is best-effort; outcome rides on exit/output. */ })
    child.stdin.end(spec.stdio.stdin.data)
  }
  const outcome = directChildResult(child)
  outcome.then((result) => {
    markSettled()
    direct.resolve(result)
  }, (error: unknown) => {
    markSettled()
    stdout.destroy()
    stderr.destroy()
    direct.reject(error)
  })
}

/**
 * Spawn one detached PGID/taskkill fallback and bind the common lifecycle.
 * @param spec - fully resolved argv, cwd, stdio, grace, cancellation, environment.
 * @param internals - test-only spill-directory, platform, and taskkill overrides.
 * @returns live subprocess handle.
 */
export function spawnSubprocess(spec: SubprocessSpawnSpec, internals: SpawnInternals = {}): LocalSubprocessHandle {
  const binding = prepareManagedProcessBinding(internals)
  const platform = internals.platform ?? process.platform
  const sweeper = internals.sweeper ?? new ExitSweeper()
  if (eligibleForWorkerSpawn(spec, platform)) {
    if (internals.workerPool !== undefined) {
      return spawnWorkerSubprocess(spec, internals, binding, platform, sweeper)
    }
    internals.onWorkerFallback?.('worker pool service is not mounted')
  }
  const [program, ...args] = spec.argv
  const stdio: import('node:child_process').StdioOptions = [
    spec.stdio.stdin === 'ignore' ? 'ignore' : 'pipe',
    spec.stdio.stdout === 'inherit' ? 'inherit' : 'pipe',
    spec.stdio.stderr === 'inherit' ? 'inherit' : 'pipe',
  ]
  if (spec.stdio.control === 'pipe') {
    while (stdio.length < SUBPROCESS_CONTROL_FD) stdio.push('ignore')
    stdio.push('overlapped')
  }
  const child = (internals.spawn ?? spawn)(program as string, args, {
    cwd: spec.cwd,
    env: controlEnvironment(childEnv(spec.env), spec.stdio.control),
    stdio,
    detached: platform !== 'win32',
    windowsHide: platform === 'win32',
  })
  const direct = directChildResult(child)
  const pid = child.pid
  const owner = fallbackOwner(
    platform,
    pid,
    child,
    internals.taskkill ?? taskkillProcessTree,
    internals.linuxProcessGroupLiveMember ?? linuxProcessGroupLiveMember,
    direct,
    sweeper,
  )
  return bindManagedProcess(spec, {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    control: controlPipe(child, spec.stdio.control),
    direct,
    owner,
  }, binding)
}
