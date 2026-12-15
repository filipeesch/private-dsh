/** Sample separately bundled ESM worker module for the pool, resolved by file URL. */

/** Sum one batch of numbers. */
export function sumBatch(input) {
  let total = 0
  for (const number of input.numbers) total += number
  return total
}

/** Yield a countdown stream. */
export function* countdown(input) {
  for (let value = input.from; value > 0; value -= 1) yield value
}
