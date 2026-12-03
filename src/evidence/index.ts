import { createHash } from 'node:crypto';
import type { Evidence, Fn, Loc, RunContext, TrustedScope } from '../ir.js';
import { auditStatus } from './policy.js';
export { finalizeEvidence } from './compose.js';

type Origin = Pick<Evidence, 'symbol' | 'judgment' | 'predicate' | 'source_origin'>;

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

export function excerpt(text: string, loc: Loc): string {
  const lines = text.split(/\r?\n/).slice(loc.line - 1, loc.endLine);
  if (!lines.length) throw new Error(`Invalid trust origin ${loc.file}:${loc.line}`);
  const last = lines.length - 1;
  lines[last] = lines[last].slice(0, loc.endColumn - 1);
  lines[0] = lines[0].slice(loc.column - 1);
  return lines.join('\n');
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
    audit_status: auditStatus(fn.symbol, hash, ctx.config.audits),
  };
}
