/**
 * @module Transfer
 * state left = s.debit
 * state right = s.credit
 * init left = 1
 * init right = 0
 * operations: transfer
 * invariant Total: left + right === 1n
 * invariant BoundaryTotal on transfer[entry, exit]: left + right === 1n
 */
export interface Balances { debit: bigint; credit: bigint }

export function transfer(s: Balances): void {
  if (s.debit > 0n) {
    s.debit = s.debit - 1n;
    s.credit = s.credit + 1n;
  }
}
