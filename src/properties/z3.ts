import { createHash } from 'node:crypto';
import { makeEvidence } from '../evidence/index.js';
import { Flow, type Fact, type Path } from '../function/flow.js';
import { display, purePredicate } from '../function/guards.js';
import { Solver, type QueryResult } from '../function/solver.js';
import { Terms, type Value } from '../function/values.js';
import type { Bounds, Evidence, Expr, Fn, Loc, RunContext, Stmt, Type } from '../ir.js';
import { assertionGoals, type AssertionGoal, type NativeProperty, type PropertyProgram } from './ir.js';

const sorts = new Set(['Int', 'Bool', 'String', 'Float64']);
const operations = new Set(['var', 'int', 'float', 'str', 'bool', 'null', 'undefined', 'call', 'not',
  'neg', 'truth', '==', '!=', '<', '<=', '>', '>=', '+', '-', '*', 'ite', 'and', 'or', 'compareChain',
  '//', '%', 'truncdiv', 'truncmod', 'jsdiv', '/', 'unsupported']);
const binary = (op: string, a: Expr, b: Expr): Expr => ({ op, args: [a, b], loc: a.loc });
const variable = (value: string, loc: Loc): Expr => ({ op: 'var', value, args: [], loc });
const not = (term: string) => `(not ${term})`;
const and = (terms: string[]) => terms.length > 1 ? `(and ${terms.join(' ')})` : terms[0] ?? 'true';
const conditions = (p: Path) => [...p.conditions, ...p.facts.map(f => f.term)];
const noValue: Value = { deps: [], gap: 'no scalar value on this exit' };
const filtered = '#property.require';
const previousFailure = '#property.ensure';

function scalarDisplay(e: Expr): string {
  if (e.op === 'call') return `${e.value}(${e.args.map(scalarDisplay).join(', ')})`;
  if (e.op === 'compareChain' && e.operators?.length === e.args.length - 1)
    return e.args.map((arg, i) => i ? `${e.operators![i-1]} ${scalarDisplay(arg)}` : scalarDisplay(arg)).join(' ');
  if (!e.args.length) return display(e);
  if (e.args.length === 2) return `(${scalarDisplay(e.args[0])} ${e.op} ${scalarDisplay(e.args[1])})`;
  return `${e.op}(${e.args.map(scalarDisplay).join(', ')})`;
}

function scalarExpr(e: Expr): Expr {
  if (!operations.has(e.op)) return { op: 'unsupported', value: `Unsupported scalar operation ${e.op}`, args: [], loc: e.loc };
  return { ...e, args: e.args.map(scalarExpr) };
}

function scalarBody(body: Stmt[]): Stmt[] {
  return body.map(s => {
    if (!['assign', 'if', 'return', 'expr', 'assert', 'raise', 'unsupported', 'pass', 'try'].includes(s.kind) || s.target?.includes('.'))
      return { kind: 'unsupported', reason: `Unmodeled scalar statement ${s.target ?? s.kind}`, loc: s.loc };
    return { ...s, expr: s.expr && scalarExpr(s.expr), body: s.body && scalarBody(s.body),
      otherwise: s.otherwise && scalarBody(s.otherwise), final: s.final && scalarBody(s.final),
      handlers: s.handlers?.map(h => ({ ...h, body: scalarBody(h.body) })) };
  });
}

function propertyBody(goal: AssertionGoal): Stmt[] {
  const body: Stmt[] = [];
  for (const step of goal.prefix) {
    if (step.kind === 'unsupported') body.push({ ...step });
    else if (step.kind === 'let' || step.kind === 'snapshot')
      body.push({ kind: 'assign', target: step.target, expr: scalarExpr(step.expr), loc: step.loc });
    else body.push({ kind: 'if', expr: { op: 'not', args: [scalarExpr(step.expr)], loc: step.loc }, loc: step.loc,
      body: [{ kind: 'raise', reason: step.kind === 'require' ? filtered : previousFailure, loc: step.loc }] });
  }
  body.push({ kind: 'return', expr: scalarExpr(goal.predicate), loc: goal.loc });
  return body;
}

// Record finite integer intervals present in entry requirements. The executor still checks each
// require in source order, including residual predicates that are not described by an interval.
function entryIntervals(property: NativeProperty, goal: AssertionGoal): Bounds {
  const ranges = new Map(property.params.filter(p => p.type.kind === 'Int').map(p => [p.name, [-Infinity, Infinity]]));
  function integer(e: Expr): number {
    const negative = e.op === 'neg';
    const value = negative ? e.args[0] : e;
    if (value.op !== 'int') return NaN;
    const n = Number(value.value) * (negative ? -1 : 1);
    return Number.isSafeInteger(n) ? n : NaN;
  }
  function between(left: Expr, op: string, right: Expr) {
    const parameter = left.op === 'var' ? left : right;
    const interval = parameter.op === 'var' && ranges.get(String(parameter.value));
    const constant = integer(parameter === left ? right : left);
    if (!interval || !Number.isSafeInteger(constant)) return;
    const less = parameter === left ? '<' : '>';
    const greater = parameter === left ? '>' : '<';
    if (op === less || op === less + '=' || op === '==') interval[1] = Math.min(interval[1], constant - Number(op === less));
    if (op === greater || op === greater + '=' || op === '==') interval[0] = Math.max(interval[0], constant + Number(op === greater));
  }
  function collect(e: Expr) {
    if (e.op === 'and') e.args.forEach(collect);
    else if (e.op === 'compareChain') e.operators?.forEach((op, i) => between(e.args[i], op, e.args[i + 1]));
    else if (e.args.length === 2) between(e.args[0], e.op, e.args[1]);
  }
  for (const step of goal.prefix) {
    if (step.kind !== 'require') break;
    collect(step.expr);
  }
  return Object.fromEntries([...ranges].filter(([, r]) => r.every(Number.isSafeInteger) && r[0] <= r[1])) as Bounds;
}

function boundExpressions(bounds: Bounds, property: NativeProperty): Expr[] | undefined {
  const loc = property.loc;
  const result: Expr[] = [];
  for (const [name, [lo, hi]] of Object.entries(bounds)) {
    if (!property.params.some(p => p.name === name && p.type.kind === 'Int')) return;
    const integer = (n: number): Expr => ({ op: 'int', value: String(n), args: [], loc });
    result.push(binary('<=', integer(lo), variable(name, loc)), binary('<=', variable(name, loc), integer(hi)));
  }
  return result;
}

/** A normal-return theorem. Its proof rows collectively cover every modeled normal return in the domain. */
interface Summary {
  symbol: string;
  arguments: string[];
  types: Type[];
  result: string;
  predicate: Expr;
  requires: Expr[];
  evidence: Evidence[];
}

function summaryFor(goal: AssertionGoal, bounds: Expr[], evidence: Evidence[]): Summary | undefined {
  const requires = [...bounds];
  let call: Expr | undefined;
  let result = '#observedResult';
  for (const step of goal.prefix) {
    if (step.kind === 'require' && !call) requires.push(step.expr);
    else if (step.kind === 'let' && step.expr.op === 'call' && !call) {
      call = step.expr;
      result = step.target;
    } else return;
  }
  let calls = call ? 1 : 0;
  function replace(e: Expr): Expr {
    if (e.op === 'call') {
      calls++;
      call = e;
      return variable(result, e.loc);
    }
    return { ...e, args: e.args.map(replace) };
  }
  const predicate = replace(goal.predicate);
  if (!call || calls !== 1 || call.argNames || call.awaited || call.args.some(a => a.op !== 'var')) return;
  const names = call.args.map(a => String(a.value));
  if (names.length !== goal.binders.length || new Set(names).size !== names.length || names.includes(result)) return;
  const types = names.map(n => goal.binders.find(p => p.name === n)?.type);
  if (!types.every((t): t is Type => !!t)) return;
  const pure = (e: Expr): boolean => operations.has(e.op) && !['call', 'unsupported', '//', '%', '/', 'truncdiv', 'truncmod'].includes(e.op) && e.args.every(pure);
  if (!requires.every(pure) || !pure(predicate)) return;
  return { symbol: String(call.value), arguments: names, types, result, predicate, requires, evidence };
}

function backend(q: QueryResult) {
  return { backend_artifact: q.artifact, backend_result_artifact: q.resultArtifact, tool_versions: { z3: q.version } };
}

type Row = Partial<Evidence> & Pick<Evidence, 'predicate' | 'judgment' | 'source_origin'>;

class ScalarAssertion {
  readonly fn: Fn;
  readonly terms: Terms;
  readonly solver: Solver;
  readonly bounds: Bounds;
  readonly scope: string;
  readonly proofs: Evidence[] = [];
  private complete = true;
  private calls = 0;
  private readonly cache = new Map<string, Promise<QueryResult>>();
  constructor(readonly program: PropertyProgram, readonly property: NativeProperty, readonly goal: AssertionGoal,
    readonly ctx: RunContext, readonly definitions: Map<string, Fn>, readonly summaries: Summary[],
    readonly rows: Map<string, Evidence>) {
    this.fn = { symbol: property.name, name: 'property', loc: property.loc, language: program.language,
      params: property.params, returns: { kind: 'Bool' }, clauses: [], body: propertyBody(goal), effect: 'pure' };
    this.terms = new Terms(this.fn);
    this.solver = new Solver(ctx, this.fn);
    this.bounds = { ...entryIntervals(property, goal), ...ctx.config.targets?.[property.name]?.bounds };
    const requires = goal.prefix.flatMap(s => s.kind === 'require' ? [scalarDisplay(s.expr)] : []);
    this.scope = ['declared scalar input types', ...requires,
      ...Object.entries(this.bounds).map(([n, [lo, hi]]) => `${lo} <= ${n} <= ${hi}`)].join(' and ');
  }

  private emit(data: Row) {
    const row = makeEvidence({ symbol: this.property.name, scope: this.scope,
      bounds: Object.keys(this.bounds).length ? this.bounds : null,
      assumptions: [`${this.program.language} built-in scalar values`,
        ...(this.program.language === 'python' ? [`Python assertions ${this.ctx.config.asserts ? 'enabled' : 'disabled'}`] : [])], ...data });
    // Two source branches can have the same simplified path formula.
    row.claim_id += '-' + createHash('sha256').update(JSON.stringify([row.source_map, row.dependencies, row.stop_reason])).digest('hex').slice(0, 12);
    this.rows.set(row.claim_id, row);
    return row;
  }

  private check(terms: string[], loc: Loc, observed: Record<string, string> = {}) {
    const key = JSON.stringify([terms, loc, observed, this.terms.declarations.size]);
    let answer = this.cache.get(key);
    if (!answer) {
      answer = this.solver.check(this.terms.declarations, terms, observed, loc, this.terms.domain);
      this.cache.set(key, answer);
    }
    return answer;
  }

  private flow(fn: Fn, stack: string[]): Flow {
    return new Flow({ fn, terms: this.terms, pre: [], asserts: this.ctx.config.asserts,
      sourceGuard: stack.length ? (p, term, expression) => {
        // Keep the passing arm as a removable premise even inside nested calls. An ordinary body
        // branch or an ignored result must not inherit this guard unless it discharges an obligation.
        const certificate = this.emit({ judgment: 'runtime_guard', predicate: scalarDisplay(expression), source_origin: expression.loc,
          own_level: 'runtime_checked', target_level: 'runtime_checked', path_condition: and([...conditions(p), term]), source_map: [...p.trace, expression.loc],
          observation_events: ['guard'], applicability: `continuation after executable guard in ${fn.symbol}`,
          backend_artifact: this.ctx.artifact('source-guard.json', JSON.stringify({ symbol: fn.symbol, expression, continuation: term })) });
        return { term, dependencies: [certificate.claim_id], dependency_scopes: {
          [certificate.claim_id]: { covered: true, required: term, provided: certificate.applicability } } };
      } : undefined,
      maxStates: this.ctx.config.maxStates, maxDepth: this.ctx.config.maxDepth, resolve: () => undefined,
      definition: symbol => this.definitions.get(symbol), emit: data => this.emit(data),
      query: (terms, loc) => this.check(terms, loc), division: async () => {},
      sourceCall: (expr, args, path) => this.call(expr, args, path, stack) });
  }

  private async call(expr: Expr, args: Value[], path: Path, stack: string[]) {
    const target = this.definitions.get(String(expr.value));
    const caller = { ...path, trace: [...path.trace, expr.loc] };
    const gap = (reason: string) => [{ p: { ...caller, status: 'gap' as const, reason }, v: noValue }];
    if (!target || target.unsafe || target.async || expr.awaited || target.captures?.length || target.receiver)
      return gap(`Unsupported or unresolved scalar call ${expr.value}`);
    if (expr.argNames || args.length !== target.params.length ||
        !args.every((a, i) => a.term && a.sort === target.params[i].type.kind)) return gap(`Unresolved argument binding at ${target.symbol}`);
    if (stack.includes(target.symbol) || stack.length >= this.ctx.config.maxDepth || ++this.calls > Math.min(this.ctx.config.maxStates, 4096))
      return gap(`Scalar call depth or path budget exhausted at ${target.symbol}`);
    const before = await this.check(conditions(caller), expr.loc);
    // Preserve counterfactual exits ruled out only by guards or by other call certificates.
    // The final assertion decides whether excluding such an exit requires those dependencies.
    const withoutCertificates = (p: Path) => [...p.conditions, ...p.facts.filter(f => !f.dependencies.length).map(f => f.term)];
    if (before.status === 'unsat' && (await this.check(withoutCertificates(caller), expr.loc)).status === 'unsat') return [];
    if (before.status === 'unknown') return gap(before.reason);
    const frame: Path = { ...caller, env: new Map(target.params.map((p, i) => [p.name, args[i]])),
      result: undefined, guards: [], decisions: [], snapshots: new Map(), entry: true, trace: [...caller.trace, target.loc] };
    const available = before.status === 'sat' ? await this.applicable(target, expr, args, caller) : [];
    const flow = this.flow(target, [...stack, target.symbol]);
    const exits = await flow.block([frame], scalarBody(target.body));
    const steps = [];
    for (const exit of exits) {
      const ret = exit.status === 'return' || exit.status === 'active';
      const resumed: Path = { ...exit, env: caller.env, guards: caller.guards, decisions: caller.decisions,
        snapshots: caller.snapshots, entry: false, result: caller.result, status: ret ? 'active' : exit.status };
      const reachable = await this.check(conditions(exit), expr.loc);
      if (reachable.status === 'unsat' && (await this.check(withoutCertificates(exit), expr.loc)).status === 'unsat') continue;
      if (reachable.status === 'unknown') { steps.push(...gap(reachable.reason)); continue; }
      resumed.facts = [...exit.facts];
      let v = exit.result ?? { type: { kind: target.language === 'python' ? 'Null' : 'Undefined' } as Type, deps: [] };
      if (ret && v.sort && v.term) {
        const exact = v;
        v = this.terms.fresh({ kind: v.sort }, `return_${target.name}`);
        // Keep exact source semantics even when a previous normal-return theorem is too weak or inapplicable.
        // A SAT witness always includes this equation. A proof can discard it in favor of a matched theorem.
        resumed.facts.push({ term: `(= ${v.term} ${exact.term})`, dependencies: [] });
        for (const { summary, bindings, domain, match } of available) {
          const env = new Map(bindings).set(summary.result, v);
          const conclusion = purePredicate(summary.predicate, env, bindings, target.language);
          if (!conclusion.term) continue;
          const deps = [...summary.evidence.map(r => r.claim_id), match.claim_id];
          resumed.facts.push({ term: `(=> ${domain} ${conclusion.term})`, dependencies: deps,
            dependency_scopes: Object.fromEntries(deps.map(id => [id, { covered: true,
              required: and(conditions(caller)), provided: match.predicate }])) });
        }
      }
      steps.push({ p: resumed, v: ret ? v : noValue, returnedFromCall: ret });
    }
    return steps;
  }

  private async applicable(target: Fn, call: Expr, args: Value[], p: Path) {
    const result = [];
    for (const summary of this.summaries) {
      if (summary.symbol !== target.symbol || !summary.types.every((t, i) => args[i]?.sort === t.kind)) continue;
      const bindings = new Map(summary.arguments.map((n, i) => [n, args[i]]));
      const requires = summary.requires.map(e => purePredicate(e, bindings, bindings, target.language).term);
      if (!requires.every((t): t is string => t !== undefined)) continue;
      const domain = and(requires);
      const outside = await this.check([...conditions(p), not(domain)], call.loc);
      const inside = outside.status === 'sat' ? await this.check([...conditions(p), domain], call.loc) : undefined;
      const state = outside.status === 'unsat' ? 'in-domain' : inside?.status === 'unsat' ? 'out-of-domain'
        : inside?.status === 'sat' ? 'mixed-domain' : 'unknown-domain';
      const match = this.emit({ judgment: 'call_scope', predicate: `${target.symbol} ${state} for ${summary.evidence[0].symbol}`,
        source_origin: call.loc, source_map: [...p.trace, ...summary.evidence.map(e => e.source_origin)],
        observation_events: ['call'], applicability: `domain check for actuals ${call.args.map(scalarDisplay).join(', ')} against ${domain}`,
        path_condition: and(conditions(p)), ...backend(inside ?? outside),
        ...(state === 'unknown-domain' ? { coverage_gaps: [(inside ?? outside).reason] } : { own_level: 'proved' as const }),
        explored_states_or_depth: { outside_query: outside.artifact, inside_query: inside?.artifact } });
      if (state === 'in-domain') result.push({ summary, bindings, domain, match });
    }
    return result;
  }

  private async minimize(base: string[], facts: Fact[], proof: QueryResult, loc: Loc) {
    // Prefer a call theorem when it discharges the goal without the unfolded return equations.
    let needed = [...facts];
    const order = [...needed].sort((a, b) => Number(!!a.dependencies.length) - Number(!!b.dependencies.length));
    for (const fact of order) {
      const rest = needed.filter(f => f !== fact);
      const trial = await this.check([...base, ...rest.map(f => f.term)], loc);
      if (trial.status === 'unsat') { needed = rest; proof = trial; }
    }
    return { ...backend(proof), dependencies: [...new Set(needed.flatMap(f => f.dependencies))],
      dependency_scopes: Object.assign({}, ...needed.map(f => f.dependency_scopes)) };
  }

  async run(): Promise<Summary | undefined> {
    const domain = boundExpressions(this.ctx.config.targets?.[this.property.name]?.bounds ?? {}, this.property);
    const identity = { predicate: scalarDisplay(this.goal.predicate), source_origin: this.goal.loc };
    if (!domain) {
      this.emit({ ...identity, judgment: 'property_gap', coverage_gaps: ['Configured bound names an unavailable integer input'] });
      return;
    }
    const initial = domain.map(e => purePredicate(e, this.terms.initial, this.terms.initial, this.program.language).term!);
    const paths = await this.flow(this.fn, []).run(initial);
    let reached = false;
    const exclusions: Evidence[] = [];
    let filterWitness: QueryResult | undefined;
    const exitsBeforeAssertion = new Set<string>();
    for (const p of paths) {
      const base = conditions(p);
      const observed = { ...this.terms.inputs };
      const q = await this.check(base, this.goal.loc, observed);
      const common = { ...identity, ...backend(q), path_condition: and(base), source_map: [this.goal.loc, ...p.trace] };
      if (q.status === 'unsat') {
        if ((p.status === 'return' || p.status === 'gap') && p.facts.some(f => f.dependencies.length)) {
          const goal = p.status === 'return' && p.result?.sort === 'Bool' ? [...p.conditions, not(p.result.term!)] : p.conditions;
          const exclusion = await this.minimize(goal, p.facts, q, this.goal.loc);
          if (exclusion.dependencies.length) exclusions.push(this.emit({ ...common, ...exclusion, judgment: 'property_path_excluded',
            own_level: 'proved', observation_events: ['ensure'], applicability: 'excluded failure on a counterfactual continuation' }));
        }
        continue;
      }
      if (q.status === 'unknown' || p.status === 'gap' || !['return', 'reject'].includes(p.status)) {
        this.complete = false;
        this.emit({ ...common, judgment: 'property_gap', observation_events: ['gap'], coverage_gaps: [q.status === 'unknown' ? q.reason : p.reason || p.status] });
        continue;
      }
      if (p.status === 'reject') {
        exitsBeforeAssertion.add(p.reason);
        if (p.reason === filtered || p.reason === previousFailure) { filterWitness = q; continue; }
        this.emit({ ...common, judgment: 'property_exception', observation_events: ['exception'], applicability: 'escaping exception before assertion',
          stop_reason: p.reason, coverage_gaps: [`${p.reason} prevents observing this assertion on this path`],
          explored_states_or_depth: { witness: q.values } });
        continue;
      }
      reached = true;
      if (p.result?.sort !== 'Bool' || !p.result.term) {
        this.complete = false;
        this.emit({ ...common, judgment: 'property_gap', coverage_gaps: ['Assertion predicate is not a modeled boolean'] });
        continue;
      }
      const bad = [...p.conditions, not(p.result.term)];
      const proof = await this.check([...bad, ...p.facts.map(f => f.term)], this.goal.loc, observed);
      const normal = { ...common, judgment: 'property_assertion', observation_events: ['return', 'ensure'],
        applicability: 'reachable normal execution at ensure', explored_states_or_depth: { reachability_query: q.artifact,
          reachability_result: q.resultArtifact, witness: q.values } };
      if (proof.status !== 'unsat') {
        this.complete = false;
        this.emit({ ...normal, ...backend(proof), ...(proof.status === 'sat' ? { policy_result: 'violated' as const,
          counterexample: { inputs: proof.values, path: p.trace, assertion: false } } : { coverage_gaps: [proof.reason] }) });
        continue;
      }
      this.proofs.push(this.emit({ ...normal, ...await this.minimize(bad, p.facts, proof, this.goal.loc),
        own_level: Object.keys(this.bounds).length ? 'bounded_proved' : 'proved' }));
    }
    if (!reached) {
      // Include exact paths and equations in the standalone reachability check, even when every normal
      // path was pruned before reaching the observation. A filter witness alone cannot certify vacuity.
      const exits = paths.filter(p => p.status === 'return').map(p => and(conditions(p)));
      const reach = await this.check([exits.length ? `(or ${exits.join(' ')})` : 'false'], this.goal.loc);
      const exhaustive = this.complete && reach.status === 'unsat';
      const emptyDomain = exhaustive && exitsBeforeAssertion.size === 1 && exitsBeforeAssertion.has(filtered);
      const reason = emptyDomain ? 'No input satisfies the property requirements' : exhaustive
        ? exitsBeforeAssertion.has(previousFailure) ? 'No normal execution reaches this assertion after earlier checks' : 'No reachable normal execution at this assertion'
        : 'Normal reachability is unresolved';
      this.emit({ ...identity, ...backend(reach), judgment: emptyDomain ? 'property_precondition_unsatisfiable' : 'property_vacuity', observation_events: ['ensure'],
        coverage_gaps: [reason], stop_reason: reason, source_map: [this.goal.loc, ...paths.flatMap(p => p.trace)],
        explored_states_or_depth: { excluded_input_witness: filterWitness?.values } });
    }
    if (this.complete && this.proofs.length) return summaryFor(this.goal, domain, [...this.proofs, ...exclusions]);
  }
}

// A property about an outer function may use a theorem about an inner function, even when the
// caller's test file sorts first. Peer properties of the same function are checked independently.
function dependencyOrder(properties: NativeProperty[], functions: Map<string, Fn>): NativeProperty[] {
  const subjects = new Map<NativeProperty, Set<string>>();
  const providers = new Map<string, NativeProperty[]>();
  for (const p of properties) {
    const names = new Set<string>();
    for (const goal of assertionGoals(p)) {
      const symbol = summaryFor(goal, [], [])?.symbol;
      if (symbol) names.add(symbol);
    }
    subjects.set(p, names);
    for (const symbol of names) providers.set(symbol, [...(providers.get(symbol) ?? []), p]);
  }
  const ordered: NativeProperty[] = [];
  const visited = new Set<NativeProperty>();
  function visit(p: NativeProperty) {
    if (visited.has(p)) return;
    visited.add(p);
    const seen = new Set<string>();
    function expression(e: Expr) {
      for (const arg of e.args) expression(arg);
      if (e.op !== 'call') return;
      const symbol = String(e.value);
      if (seen.has(symbol)) return;
      seen.add(symbol);
      if (!subjects.get(p)!.has(symbol)) for (const provider of providers.get(symbol) ?? []) visit(provider);
      statements(functions.get(symbol)?.body ?? []);
    }
    function statements(body: Stmt[]) {
      for (const s of body) {
        if (s.expr) expression(s.expr);
        for (const branch of [s.body, s.otherwise, s.final, ...(s.handlers ?? []).map(h => h.body)]) if (branch) statements(branch);
      }
    }
    for (const step of p.steps) if (step.kind !== 'unsupported') expression(step.expr);
    ordered.push(p);
  }
  properties.forEach(visit);
  return ordered;
}

export async function analyzeZ3(program: PropertyProgram, ctx: RunContext): Promise<Evidence[]> {
  if (program.diagnostics.length) return [];
  const functions = new Map(program.functions.map(fn => [fn.symbol, fn]));
  const summaries: Summary[] = [];
  const rows = new Map<string, Evidence>();
  const scalarProperties = program.properties.filter(p => p.params.every(arg => sorts.has(arg.type.kind)));
  for (const property of dependencyOrder(scalarProperties, functions)) {
    const produced: Summary[] = [];
    for (const goal of assertionGoals(property)) {
      const summary = await new ScalarAssertion(program, property, goal, ctx, functions, summaries, rows).run();
      if (summary) produced.push(summary);
    }
    summaries.push(...produced);
  }
  return [...rows.values()];
}
