/** Worker module used by worker-pool tests; exports named handlers only. */

import { parentPort } from 'node:worker_threads'

let lastCallId: number | undefined
parentPort?.on('message', (message: unknown) => {
  if (typeof message === 'object' && message !== null && 'id' in message) {
    const id = (message as { readonly id?: unknown }).id
    if (typeof id === 'number') lastCallId = id
  }
})

function sendRaw(post: { readonly message: unknown; readonly withCurrentId?: boolean }): void {
  let message = post.message
  if (post.withCurrentId === true && typeof message === 'object' && message !== null) {
    message = { ...(message as Record<string, unknown>), id: lastCallId }
  }
  parentPort?.postMessage(message)
}

/** Post protocol messages while the calling handler runs. */
export async function raw(input: {
  readonly posts?: readonly { readonly message: unknown; readonly withCurrentId?: boolean }[]
  readonly delayMs?: number
  readonly throwMessage?: string
  readonly value?: unknown
}): Promise<unknown> {
  for (const post of input.posts ?? []) sendRaw(post)
  if (input.delayMs !== undefined) await new Promise(resolve => setTimeout(resolve, input.delayMs))
  if (input.throwMessage !== undefined) throw new Error(input.throwMessage)
  return input.value
}

/** Schedule messages that arrive after the handler call has settled. */
export function postLater(input: { readonly ms: number; readonly messages: readonly unknown[] }): string {
  setTimeout(() => {
    for (const message of input.messages) parentPort?.postMessage(message)
  }, input.ms)
  return 'scheduled'
}

/** Yield items after posting protocol messages from an active stream call. */
export async function* rawStream(input: {
  readonly posts?: readonly { readonly message: unknown; readonly withCurrentId?: boolean }[]
  readonly items?: readonly number[]
}): AsyncGenerator<number, void, void> {
  for (const post of input.posts ?? []) sendRaw(post)
  for (const item of input.items ?? []) yield item
}

/** Return the input unchanged. */
export function echo(input: unknown): unknown {
  return input
}

/** Throw a coded error to exercise handler-failure mapping. */
export function fail(input: { readonly message: string; readonly code: string }): never {
  const error = new Error(input.message) as Error & { code: string }
  error.name = 'FixtureFailure'
  error.code = input.code
  throw error
}

/** Resolve after a delay with the supplied value. */
export async function delayed(input: { readonly ms: number; readonly value: string }): Promise<string> {
  await new Promise(resolve => setTimeout(resolve, input.ms))
  return input.value
}

/** Exit the worker process unexpectedly. */
export function crash(): never {
  process.exit(1)
}

/** Allocate beyond the worker's heap limit. */
export function exhaust(): never {
  const retained: number[][] = []
  for (;;) retained.push(new Array<number>(250_000).fill(1))
}

/** Yield a range while recording produced items in a shared counter. */
export async function* range(input: { readonly count: number; readonly counter?: SharedArrayBuffer }): AsyncGenerator<number, void, void> {
  const counter = input.counter === undefined ? undefined : new Int32Array(input.counter)
  for (let index = 0; index < input.count; index += 1) {
    if (counter !== undefined) Atomics.add(counter, 0, 1)
    yield index
  }
}

/** Report the byte length of a transferred buffer. */
export function byteLength(input: { readonly bytes: Uint8Array }): number {
  return input.bytes.byteLength
}
