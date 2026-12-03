import { excerpt, makeEvidence } from '../evidence/index.js';
import type { Evidence, Expr, Loc } from '../ir.js';
import { digest } from '../report.js';
import type { AssertionGoal, NativeProperty, PropertyProgram } from './ir.js';

/** A declaration has no checker result. Backends reference its claim when they use the premise. */
export function unsafePropertyEvidence(program: PropertyProgram, property: NativeProperty, goal: AssertionGoal): Evidence {
  const source = (loc: Loc) => excerpt(program.sources[loc.file], loc);
  const symbol = `${property.loc.file}::${property.name}#${goal.assertion}`;
  const steps = [...goal.prefix, { kind: 'ensure', expr: goal.predicate, loc: goal.loc }];
  const contract = steps.map(step => source(step.loc)).join('\n');
  const bindings = new Set<string>();
  function collect(expr: Expr) {
    if (expr.op === 'call') bindings.add(String(expr.value));
    expr.args.forEach(collect);
  }
  for (const step of steps) if ('expr' in step) collect(step.expr);
  const definitions = program.functions.filter(fn => bindings.has(fn.symbol))
    .sort((left, right) => left.symbol.localeCompare(right.symbol))
    .map(fn => [fn.symbol, fn.params, fn.returns, digest(program.sources[fn.loc.file])]);
  const fingerprint = digest(JSON.stringify([program.language, symbol, property.params, steps, contract, definitions]));
  return makeEvidence({
    claim_id: `claim-${fingerprint.slice(0, 24)}`,
    symbol: property.name, judgment: 'unsafe_property', predicate: source(goal.loc), source_origin: goal.loc,
    scope: 'Declared property inputs and prefix at ensure', applicability: 'explicit v.unsafe_property declaration',
    observation_events: [`ensure at property step ${goal.assertion}`], policy_result: 'unsafe', completion: true,
    source_map: [property.loc, goal.loc], stop_reason: 'Explicit v.unsafe_property premise',
    trusted_scopes: [{symbol, loc: goal.loc, contract, digest: fingerprint, reason: 'v.unsafe_property', audit_status: 'unaudited'}],
  });
}
