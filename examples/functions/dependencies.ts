/**
 * @contract
 * verify: bounded_proved
 * bounds: amount=0..100
 * ensure result === amount
 */
function identity(amount: bigint): bigint {
  return amount;
}

declare function platformFee(n: bigint): bigint;

/**
 * @contract
 * verify: unsafe_proved
 * require n >= 0n
 * ensure result >= 0n
 * modifies none
 * raises none
 * reason: signed fee interface supplied by the platform
 */
function fee(n: bigint): bigint {
  return platformFee(n);
}

/**
 * @contract
 * verify: proved
 * require amount >= 0n
 * ensure result >= 0n
 * ensure amount + 1n > amount
 */
export function invoice(amount: bigint): bigint {
  const charge = fee(amount);
  return charge;
}

/**
 * @contract
 * verify: proved
 * require n >= 0n && n <= 101n
 * ensure result === n
 */
export function outside(n: bigint): bigint {
  return identity(n);
}
