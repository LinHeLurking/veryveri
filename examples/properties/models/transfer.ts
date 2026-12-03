export interface Balances {
  debit: bigint;
  credit: bigint;
}

export function transfer(s: Balances): void {
  if (s.debit > 0n) {
    s.debit = s.debit - 1n;
    s.credit = s.credit + 1n;
  }
}
