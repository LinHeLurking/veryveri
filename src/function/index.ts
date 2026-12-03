import { excerpt, makeEvidence, trustedScope } from '../evidence/index.js';
import type { Clause, Evidence, Expr, Fn, RunContext, SourceIR, Stmt } from '../ir.js';

type Claim = Partial<Evidence> & Pick<Evidence, 'judgment' | 'predicate' | 'source_origin'>;
type Guard = { expression: Expr; positive: boolean; assertion: boolean };

/** The local continuation of an actual assertion or an if with one throwing arm. */
function sourceGuard(s: Stmt): Guard | undefined {
  if (!s.expr) return;
  if (s.kind === 'assert') return { expression: s.expr, positive: true, assertion: true };
  if (s.kind !== 'if') return;
  const raises = (arm: Stmt[] = []) => arm.length === 1 && arm[0].kind === 'raise';
  if (raises(s.body) && !s.otherwise?.length) return { expression: s.expr, positive: false, assertion: false };
  if (raises(s.otherwise) && !s.body?.length) return { expression: s.expr, positive: true, assertion: false };
}

/** Compare only side-effect-free scalar syntax. Never infer an implication from text. */
function scalarKey(expr: Expr, fn: Fn): string | undefined {
  function shape(e: Expr): unknown[] | undefined {
    if (e.op === 'var' && !fn.params.some(p => p.name === e.value && ['Bool','Int','Float64','String'].includes(p.type.kind))) return;
    if (!['var','int','float','bool','str','not','neg','==','!=','<','<=','>','>=','and','or','jsAnd','jsOr'].includes(e.op)) return;
    const args = e.args.map(shape);
    if (args.every(a => a !== undefined)) return [e.op, e.value, e.codePoints, ...args];
  }
  return JSON.stringify(shape(expr));
}

function matches(guard: Guard, clause: Clause, fn: Fn) {
  let {expression, positive} = guard;
  while (expression.op === 'not' && expression.args.length === 1) {
    expression = expression.args[0];
    positive = !positive;
  }
  let target = clause.expr;
  while (target.op === 'not' && target.args.length === 1) {
    target = target.args[0];
    positive = !positive;
  }
  const wanted = scalarKey(target, fn);
  if (!wanted) return false;
  if (positive) return scalarKey(expression, fn) === wanted;
  // Ordered IEEE comparisons have an unordered NaN case. Complement only equality
  // or direct integer comparisons with no coercion or intermediate arithmetic.
  const integer = (e: Expr) => e.op === 'int' || e.op === 'var' && fn.params.some(p => p.name === e.value && p.type.kind === 'Int');
  const complements: Record<string, string> = { '==':'!=', '!=':'==', '<':'>=', '<=':'>', '>':'<=', '>=':'<' };
  if (!(expression.op in complements) || expression.args.length !== 2 ||
      !['==','!='].includes(expression.op) && !expression.args.every(integer)) return false;
  return scalarKey({...expression, op: complements[expression.op]}, fn) === wanted;
}

/** A straight-line tail can carry the immediately preceding check to a scalar return. */
function exitMatch(fn: Fn, clause: Clause, guards: Map<Stmt, {guard: Guard; row: Evidence}>) {
  const body = fn.body.filter(s => s.kind !== 'pass');
  const returned = body.at(-1)?.expr;
  if (clause.kind !== 'ensure' || clause.reject || body.at(-1)?.kind !== 'return' || returned?.op !== 'var' ||
      !body.slice(0,-1).every(s => guards.has(s))) return;
  const preceding = body.at(-2);
  const match = preceding && guards.get(preceding);
  if (!match) return;
  const substitute = (e: Expr): Expr => e.op === 'var' && e.value === 'result' ? returned : {...e, args:e.args.map(substitute)};
  return matches(match.guard, {...clause, expr:substitute(clause.expr)}, fn) ? match : undefined;
}

/** Source evidence for clauses and executable guards outside the Lean translation. */
export async function analyzeFunctions(irs: SourceIR[], ctx: RunContext): Promise<Evidence[]> {
  const rows: Evidence[] = [];
  const seen = new Set<string>();
  function analyze(fn: Fn) {
    if (seen.has(fn.symbol)) return;
    seen.add(fn.symbol);
    const emit = (claim: Claim) => {
      const row = makeEvidence({symbol: fn.symbol, target_level: fn.intent ?? 'proved', max_downgrade: fn.budget,
        assumptions: fn.assumptions ?? [], ...claim});
      rows.push(row);
      return row;
    };
    const clauses = fn.clauses;
    const requirements = clauses.filter(c => c.kind === 'require');
    const obligations: Claim[] = [];
    if (fn.modifies) obligations.push({judgment:'frame_condition', predicate:`modifies ${fn.modifies}`,
      source_origin:fn.loc, observation_events:['return','reject'], coverage_gaps:['Frame effects on caller-visible state have no checker result']});
    if (fn.raises) obligations.push({judgment:fn.raises === 'none' ? 'reject_unreachable' : 'declared_exceptions',
      predicate:`raises ${fn.raises}`, source_origin:fn.loc, observation_events:['reject'], coverage_gaps:['Escaping exceptions have no checker result']});
    if (fn.returns.kind === 'Never') obligations.push({judgment:'never', predicate:'Never', source_origin:fn.loc,
      observation_events:['return'], coverage_gaps:['Absence of normal returns has no checker result']});
    const judgment = (c: Clause) => c.kind === 'require' ? 'entry_guard' : c.reject ? 'reject_postcondition' : 'normal_postcondition';
    if (fn.unsafe) {
      const source = ctx.sources.has(fn.loc.file);
      const missing = [!fn.trustReason && 'reason', !fn.modifies && 'modifies', !fn.raises && 'raises',
        !fn.clauses.some(c => c.kind === 'ensure') && 'ensure', !source && 'source snapshot'].filter(Boolean);
      const trust: Partial<Evidence> = missing.length
        ? {coverage_gaps:[`Incomplete unsafe interface: ${missing.join(', ')}`]}
        : {policy_result:'unsafe', completion:true, trusted_scopes:[trustedScope(fn, ctx)], coverage_gaps:[],
          applicability:'explicit trusted interface', stop_reason:'explicit trust declaration'};
      if (missing.length) emit({...trust, judgment:'trusted_contract', predicate:'unsafe declaration', source_origin:fn.loc});
      for (const obligation of obligations) emit({...obligation, ...trust});
      for (const c of clauses) emit({...trust, judgment:c.kind === 'require' && c.reject ? 'rejection' : judgment(c),
        predicate:c.text, source_origin:c.loc, source_map:[fn.loc,c.loc],
        observation_events:c.kind === 'require' ? c.reject ? ['reject','return'] : ['entry'] : [c.reject ? 'reject' : 'return']});
    } else {
      obligations.forEach(emit);
      if (requirements.length) emit({judgment:'entry_satisfiability', predicate:requirements.map(c => c.text).join(' AND '),
        source_origin:requirements[0].loc, source_map:requirements.map(c => c.loc), observation_events:['entry'],
        applicability:'existence of a legal typed input', coverage_gaps:['Joint satisfiability of the declared requirements has no checker result']});
      const entry = new Map<Stmt, { guard: Guard; row: Evidence }>();
      let observations = obligations.length;
      const inspect = (body: Stmt[], atEntry: boolean) => {
        for (const s of body) {
          const candidate = sourceGuard(s);
          const text = ctx.sources.get(s.loc.file);
          const source = text && (candidate || s.kind === 'raise' || s.kind === 'unsupported') ? excerpt(text, s.loc) : '';
          // Tuple unpacking also lowers to an IR if/raise. Only an actual source
          // guard can support a runtime check claim.
          const guard = /^(?:assert|if|elif)\b/.test(source) ? candidate : undefined;
          if (guard) {
            const enabled = !guard.assertion || fn.language !== 'python' || ctx.config.asserts;
            const predicate = excerpt(text!, guard.expression.loc);
            const row = emit({judgment:'runtime_guard', predicate:guard.positive ? predicate : `not (${predicate})`,
              source_origin:s.loc, observation_events:['guard'], target_level:'runtime_checked',
              applicability:'when this check executes and control passes its rejecting arm',
              ...(enabled ? {own_level:'runtime_checked'} : {coverage_gaps:['Python assertions disabled']})});
            if (atEntry && enabled && scalarKey(guard.expression, fn)) entry.set(s, {guard, row});
            observations++;
          } else if (/^(?:raise|throw)\b/.test(source)) {
            emit({judgment:'source_exception', predicate:s.kind === 'raise' ? s.reason ?? 'exception' : source, source_origin:s.loc,
              observation_events:['raise'], applicability:'source raise site',
              coverage_gaps:[s.kind === 'unsupported' ? s.reason ?? 'Unsupported exception form' : 'Reachability and exceptional exit from the function have no checker result']});
            observations++;
          } else if (s.kind === 'unsupported' && /^assert\b/.test(source)) {
            emit({judgment:'runtime_guard', predicate:source, source_origin:s.loc, observation_events:['guard'],
              coverage_gaps:[s.reason ?? 'Unsupported assertion form']});
            observations++;
          }
          for (const branch of [s.body,s.otherwise,s.final,...(s.handlers ?? []).map(h => h.body)]) if (branch) inspect(branch, false);
          // An unmodeled prefix could rebind a parameter, exit, or bypass a later guard.
          if (s.kind !== 'pass' && (!guard || !scalarKey(guard.expression, fn))) atEntry = false;
        }
      };
      inspect(fn.body, true);
      for (const c of clauses) {
        const match = c.kind === 'require' ? [...entry.values()].find(({guard}) => matches(guard, c, fn)) : exitMatch(fn, c, entry);
        emit({judgment:judgment(c), predicate:c.text, source_origin:c.loc,
          observation_events:[c.kind === 'require' ? 'entry' : c.reject ? 'reject' : 'return'],
          ...(match ? {own_level:'runtime_checked', dependencies:[match.row.claim_id], source_map:[c.loc,match.row.source_origin],
            applicability:c.kind === 'require' ? 'entry continuation after the matching executable guard on declared scalar inputs' : 'scalar return immediately after the matching executable guard'}
            : {coverage_gaps:['No checker result for this declared clause']})});
        if (c.kind === 'require' && c.reject) {
          // Every preceding recognized top-level guard either falls through with
          // scalar arguments intact or throws out of the function. A return,
          // handler, assignment, or unknown statement ends entry matching.
          emit({judgment:'rejection', predicate:c.text, source_origin:c.loc, observation_events:['reject','return'],
            applicability:'no normal exit when the declared scalar entry requirement is false',
            ...(match ? {own_level:'runtime_checked', dependencies:[match.row.claim_id], source_map:[c.loc,match.row.source_origin]}
              : {coverage_gaps:['No matching unconditional entry guard establishes rejection of invalid inputs']})});
        }
      }
      if (!fn.clauses.length && !observations) emit({judgment:'coverage', predicate:fn.name, source_origin:fn.loc,
        coverage_gaps:['No checked function clause or executable guard']});
    }
    fn.nested?.forEach(analyze);
  }
  for (const ir of irs) ir.functions.forEach(analyze);
  return rows;
}
