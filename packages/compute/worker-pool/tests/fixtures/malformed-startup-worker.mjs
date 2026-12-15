import { parentPort } from 'node:worker_threads'

parentPort?.postMessage('invalid before ready')

/** Return the input unchanged. */
export function echo(input) {
  return input
}
