import type { Config, Evidence, Level } from '../ir.js';
import { auditStatus, carriesTrust, withinBudget } from './policy.js';

const rank: Record<Level, bigint> = { runtime_checked: 0n, bounded_proved: 1n, proved: 2n };
type RiskPath = NonNullable<Evidence['risk_paths']>[number];

/**
 * @contract
 * verify: proved
 * ensure result === (target - actual > budget ? 'unmet' : actual >= target ? 'satisfied' : 'accepted_with_downgrade')
 */
function gradeEvidence(actual: bigint, target: bigint, budget: bigint): 'satisfied' | 'accepted_with_downgrade' | 'unmet' {
  if (!withinBudget(actual, target, budget)) return 'unmet';
  return actual < target ? 'accepted_with_downgrade' : 'satisfied';
}

/** Compose raw path judgments. Only the backend can establish predicate entailment,
 * argument substitution and coverage at a particular call site. Its scope witness
 * is mandatory for bounded certificates and remains in the exported evidence.
 * @contract
 * ensure result.length === rows.length
 */
export function finalizeEvidence(rows: Evidence[], config: Config): Evidence[] {
  const raw = new Map<string, Evidence>();
  for (const row of rows) {
    if (raw.has(row.claim_id)) throw new Error(`Duplicate evidence identity: ${row.claim_id}`);
    raw.set(row.claim_id, row);
  }
  const finished = new Map<string, Evidence>();
  // Keep bounded ancestry separate from strength: a bounded proof may also
  // depend on a runtime guard, in which case its effective rank hides the bound.
  const boundedClaims = new Set(
    rows
      .filter(
        (r) =>
          r.own_level === 'bounded_proved' ||
          (typeof r.bounds === 'object' && r.bounds !== null && Object.keys(r.bounds).length > 0),
      )
      .map((r) => r.claim_id),
  );
  const active = new Set<string>();
  // A cycle truncates traversal at the current ancestor. Its risk paths depend
  // on the starting claim, so only memoize fully expanded subgraphs.
  let cutEdges = 0;

  function visit(row: Evidence): Evidence {
    const cached = finished.get(row.claim_id);
    if (cached) return cached;
    active.add(row.claim_id);
    const initialCuts = cutEdges;
    const assumptions = new Set(row.assumptions);
    const gaps = new Set(row.coverage_gaps);
    const reasons = new Set(row.policy_reasons ?? []);
    const paths: RiskPath[] = row.trusted_scopes.map((s) => ({
      claims: [row.claim_id],
      trusted_scope: {
        ...s,
        audit_status: auditStatus(s.symbol, s.digest, config.audits),
      },
    }));
    const assumption = row.policy_result === 'unsafe';
    const ownLevel = assumption ? null : row.own_level;
    let effective = ownLevel;
    let unresolved = !row.completion || gaps.size > 0 || row.policy_result === 'unknown';
    let insufficient = false;
    const inherited: RiskPath[] = [];
    for (const id of new Set(row.dependencies)) {
      const dep = raw.get(id);
      if (!dep || active.has(id)) {
        if (dep) cutEdges++;
        gaps.add(`${dep ? 'Circular' : 'Missing'} dependency ${id}`);
        unresolved = true;
        continue;
      }
      const child = visit(dep);
      for (const assumption of child.assumptions) assumptions.add(assumption);
      for (const path of child.risk_paths ?? [])
        inherited.push({ claims: [row.claim_id, ...path.claims], trusted_scope: path.trusted_scope });
      const match = row.dependency_scopes?.[id];
      if (boundedClaims.has(id)) boundedClaims.add(row.claim_id);
      if (match?.covered === false || (!match && boundedClaims.has(id))) {
        gaps.add(
          `Scope not established for ${id}: required ${match?.required ?? row.scope}, provided ${match?.provided ?? child.scope}`,
        );
        insufficient = true;
      }
      if (child.policy_result === 'unsafe') continue;
      if (child.effective_level === null) {
        gaps.add(`Unavailable dependency ${id} (${child.policy_result})`);
        unresolved = true;
      } else if (effective && rank[child.effective_level] < rank[effective]) effective = child.effective_level;
    }
    // This branch governs retention of transitive trust for both the gate and the risk index.
    if (carriesTrust(paths.length > 0, inherited.length > 0)) paths.push(...inherited);
    const scopes = [...new Map(paths.map((p) => [p.trusted_scope.digest, p.trusted_scope])).values()];
    const forbidden = scopes.filter(
      (s) => config.trust === 'deny' || (config.trust === 'approved' && s.audit_status !== 'approved'),
    );
    for (const s of forbidden)
      reasons.add(`Trust policy ${config.trust} rejected ${s.symbol} (${s.audit_status})`);
    const budget = row.max_downgrade ?? config.maxDowngrade;
    if (!Number.isSafeInteger(budget) || budget < 0) throw new Error(`Invalid downgrade budget ${budget}`);
    let policy: Evidence['policy_result'];
    if (row.policy_result === 'violated' || row.counterexample !== null) {
      policy = 'violated';
      effective = null;
    } else if (assumption && !unresolved && !insufficient && row.trusted_scopes.length > 0) {
      policy = forbidden.length ? 'unmet' : 'unsafe';
    } else if (insufficient || unresolved || !effective) {
      policy = insufficient || forbidden.length || row.policy_result === 'unmet' ? 'unmet' : 'unknown';
      effective = null;
    } else {
      const grade = gradeEvidence(rank[effective], rank[row.target_level], BigInt(budget));
      if (grade === 'unmet')
        reasons.add(`Effective ${effective} falls below ${row.target_level} with downgrade budget ${budget}`);
      policy = forbidden.length ? 'unmet' : grade;
    }
    active.delete(row.claim_id);
    paths.sort(
      (a, b) =>
        Number(b.trusted_scope.audit_status === 'stale') - Number(a.trusted_scope.audit_status === 'stale') ||
        a.claims.length - b.claims.length ||
        a.claims.join('/').localeCompare(b.claims.join('/')),
    );
    const result: Evidence = {
      ...row,
      own_level: ownLevel,
      effective_level: effective,
      policy_result: policy,
      policy_reasons: [...reasons],
      assumptions: [...assumptions],
      coverage_gaps: [...gaps],
      trusted_scopes: scopes,
      risk_paths: paths,
      max_downgrade: budget,
    };
    if (cutEdges === initialCuts) finished.set(row.claim_id, result);
    return result;
  }
  return rows.map(visit);
}
