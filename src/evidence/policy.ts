/**
 * @contract
 * verify: proved
 * ensure result === (target - actual <= budget)
 */
export function withinBudget(actual: bigint, target: bigint, budget: bigint): boolean {
  return actual + budget >= target;
}

/**
 * @contract
 * verify: proved
 * ensure result === !(!direct && !inherited)
 */
export function carriesTrust(direct: boolean, inherited: boolean): boolean {
  return direct || inherited;
}

export function auditStatus(symbol: string, hash: string, audits: Record<string, string>): 'approved' | 'stale' | 'unaudited' {
  const recorded = audits[symbol];
  if (recorded === undefined) return 'unaudited';
  return recorded === hash ? 'approved' : 'stale';
}
