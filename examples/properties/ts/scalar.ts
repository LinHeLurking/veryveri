export function increment(value: bigint): bigint {
  if (value < 0n) throw new RangeError('value must be nonnegative');
  return value + 1n;
}
