/**
 * Worker-pool handler that decompresses one current-generation Zstandard log
 * and parses its JSONL rows into streamed items. Validation and restoration
 * stay on the main thread so both read paths share one implementation.
 */

import { readFile } from 'node:fs/promises'
import {
  assertZstdHeaderFrame,
  JsonlLineBuffer,
  parseEventRow,
} from './format.ts'
import { createZstdFrameDecoder, scanZstdFrames } from './zstd.ts'

/** Input for one worker-backed log decode. */
export interface DecodeStoredLogInput {
  /** Absolute path of the current-generation artifact to read. */
  readonly path: string
}

/** Header record bytes sent before any event rows. */
export interface ReadWorkerHeaderItem {
  readonly kind: 'header'
  readonly bytes: Uint8Array
}

/** One parsed event row, or a parse-failure marker handled by the scanner recovery rules. */
export type ReadWorkerRowItem =
  | { readonly kind: 'row'; readonly parsed: true; readonly value: unknown; readonly endByte: number }
  | { readonly kind: 'row'; readonly parsed: false; readonly endByte: number }

/** Marker for the end of complete frames with their absolute plaintext byte count. */
export interface ReadWorkerCompleteItem {
  readonly kind: 'complete'
  readonly inputBytes: number
}

/** The incomplete final frame's bytes, recovered on the main thread. */
export interface ReadWorkerTornItem {
  readonly kind: 'torn'
  readonly start: number
  readonly bytes: Uint8Array
}

/** One item streamed from the log decode worker. */
export type ReadWorkerItem =
  | ReadWorkerHeaderItem
  | ReadWorkerRowItem
  | ReadWorkerCompleteItem
  | ReadWorkerTornItem

/**
 * Decompress complete Zstandard frames and yield the header bytes, parsed rows
 * in order, a complete-frames marker, and any torn final frame bytes.
 * @param input - artifact path to decode.
 * @returns streamed header, row, completion, and torn-frame items.
 */
export async function* decodeStoredLog(input: DecodeStoredLogInput): AsyncGenerator<ReadWorkerItem, void, void> {
  const buffer = await readFile(input.path)
  const { frames, tornStart } = scanZstdFrames(buffer)
  if (frames.length === 0) throw new Error('empty or header-less Zstandard session log')
  const decoder = createZstdFrameDecoder()
  try {
    const decodedFrames = decoder.decode(buffer, frames)
    const headerFrame = decodedFrames.next()
    const header = headerFrame.value as Buffer
    assertZstdHeaderFrame(header)
    yield { kind: 'header', bytes: Uint8Array.from(header) }
    const lines = new JsonlLineBuffer(header.length)
    for (const plaintext of decodedFrames) {
      for (const { line, endByte } of lines.feed(plaintext)) {
        const row = parseEventRow(line)
        yield row.parsed
          ? { kind: 'row', parsed: true, value: row.value, endByte }
          : { kind: 'row', parsed: false, endByte }
      }
    }
    yield { kind: 'complete', inputBytes: lines.inputBytes }
    if (tornStart !== undefined) {
      yield { kind: 'torn', start: tornStart, bytes: Uint8Array.from(buffer.subarray(tornStart)) }
    }
  } finally {
    decoder.close()
  }
}
