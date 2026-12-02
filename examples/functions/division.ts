/** @contract
 * require d !== 0n else reject
 * ensure n === d * result.quotient + result.remainder
 * ensure (result.remainder < 0n ? -result.remainder : result.remainder) < (d < 0n ? -d : d)
 * ensure result.remainder === 0n || (result.remainder < 0n) === (n < 0n)
 */
export function divide(n: bigint, d: bigint) {
  return { quotient: n / d, remainder: n % d };
}
