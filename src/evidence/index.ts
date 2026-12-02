import { createHash } from 'node:crypto';
import type { Config, Evidence, Fn, Level, Loc, RunContext, TrustedScope } from '../ir.js';
import { carriesTrust, withinBudget } from './policy.js';

const rank: Record<Level, bigint> = { runtime_checked: 0n, bounded_proved: 1n, proved: 2n };
type Origin = Pick<Evidence, 'symbol' | 'judgment' | 'predicate' | 'source_origin'>;
type RiskPath = NonNullable<Evidence['risk_paths']>[number];

// Sort dictionary keys so equivalent bounds and type maps have stable digests.
function json(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

function digest(value: unknown): string {
  return createHash('sha256').update(json(value)).digest('hex');
}

export function makeEvidence(input: Origin & Partial<Evidence>): Evidence {
  const { symbol, source_origin, judgment, predicate } = input;
  const observation_events = input.observation_events ?? [];
  const applicability = input.applicability ?? 'declared input domain';
  const path_condition = input.path_condition ?? 'true';
  const scope = input.scope ?? applicability;
  const bounds = input.bounds ?? null;
  const own_level = input.own_level ?? null;
  return {
    claim_id: `claim-${digest([symbol, source_origin, judgment, predicate, observation_events, applicability, path_condition, scope, bounds]).slice(0, 24)}`,
    observation_events,
    applicability,
    path_condition,
    scope,
    bounds,
    own_level,
    target_level: 'proved',
    effective_level: own_level,
    policy_result: own_level ? 'satisfied' : 'unknown',
    assumptions: [],
    dependencies: [],
    trusted_scopes: [],
    source_map: [source_origin],
    counterexample: null,
    coverage_gaps: [],
    completion: own_level !== null || input.policy_result === 'violated',
    explored_states_or_depth: null,
    stop_reason: '',
    backend_artifact: null,
    tool_versions: {},
    ...input,
  };
}

function excerpt(text: string, loc: Loc): string {
  const lines = text.split(/\r?\n/).slice(loc.line - 1, loc.endLine);
  if (!lines.length) throw new Error(`Invalid trust origin ${loc.file}:${loc.line}`);
  const last = lines.length - 1;
  lines[last] = lines[last].slice(0, loc.endColumn - 1);
  lines[0] = lines[0].slice(loc.column - 1);
  return lines.join('\n');
}

function auditStatus(symbol: string, hash: string, config: Config): TrustedScope['audit_status'] {
  const recorded = config.audits[symbol];
  if (recorded === undefined) return 'unaudited';
  return recorded === hash ? 'approved' : 'stale';
}

export function trustedScope(fn: Fn, ctx: RunContext): TrustedScope {
  const text = ctx.sources.get(fn.loc.file);
  if (text === undefined) throw new Error(`Missing source for trust digest: ${fn.loc.file}`);
  const clauses = fn.clauses.map((c) =>
    c.text.startsWith(`${c.kind} `)
      ? c.text
      : `${c.kind} ${c.text}${c.reject ? (c.kind === 'require' ? ' else reject' : ' on reject') : ''}`,
  );
  if (fn.modifies !== undefined) clauses.push(`modifies ${fn.modifies}`);
  if (fn.raises !== undefined) clauses.push(`raises ${fn.raises}`);
  const contract = clauses.join('\n');
  const reason = fn.trustReason ?? '';
  const target = ctx.config.targets?.[fn.symbol] ?? ctx.config.targets?.[fn.name];
  const scopeBounds =
    fn.intent === 'bounded_proved' || fn.bounds || target
      ? {
          defaults: ctx.config.bounds,
          local: fn.bounds,
          target,
        }
      : null;
  const hash = digest({
    version: 1,
    symbol: fn.symbol,
    language: fn.language,
    code: excerpt(text, fn.loc),
    contract,
    reason,
    level: fn.intent,
    scopeBounds,
    params: fn.params,
    returns: fn.returns,
  });
  return {
    symbol: fn.symbol,
    loc: fn.loc,
    reason,
    contract,
    digest: hash,
    audit_status: auditStatus(fn.symbol, hash, ctx.config),
  };
}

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
        audit_status: auditStatus(s.symbol, s.digest, config),
      },
    }));
    let effective = row.own_level;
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
    } else if (insufficient || unresolved || !effective) {
      policy = insufficient || row.policy_result === 'unmet' ? 'unmet' : 'unknown';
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
