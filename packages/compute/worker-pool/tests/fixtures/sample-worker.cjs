/** Sample CommonJS worker module for the pool, resolved by file URL. */
exports.double = function double(input) {
  return input.value * 2
}
