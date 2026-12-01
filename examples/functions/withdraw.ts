type Account = Readonly<{
  balance: bigint;
  status: 'active' | 'closed';
}>;

/**
 * @contract
 * verify: bounded_proved
 * bounds: account.balance=0..4, amount=0..4
 * require account.status === 'active'
 * require 0n <= amount && amount <= account.balance
 * ensure result.balance === account.balance - amount
 * ensure result.status === account.status
 */
export function withdraw(account: Account, amount: bigint): Account {
  return { ...account, balance: account.balance - amount };
}

/**
 * @contract
 * verify: bounded_proved
 * ensure result > 0n
 */
export function positive(n: bigint): bigint {
  if (n > 0n) return n;
  return 1n;
}
