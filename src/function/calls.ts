import type { Clause, Evidence, Expr, Fn, Level, Loc, Type } from '../ir.js';
import { evalExpr, readPath, writePath, type Terms, type Value } from './values.js';
import { display, purePredicate, variable } from './guards.js';
import { pathName } from './flow.js';
import type { QueryResult } from './solver.js';

export interface CallFrame {
  conditions: string[];
  loc: Loc;
  facts?: CallCase['facts'];
  preconditions?: string[];
  missing?: { terms: string[]; provided: string }[];
}

export interface CallServices {
  proofLevel?: Level;
  terms: Terms;
  fn: Fn;
  resolve: (symbol: string) => CallSummary | undefined;
  query: (conditions: string[], loc: Loc) => Promise<QueryResult>;
  emit: (data: Partial<Evidence> & { judgment: string; predicate: string; source_origin: Loc }) => Evidence;
}

export interface SummaryFact {
  expr: Expr;
  event: 'return' | 'reject';
  evidence: Evidence[];
}

export interface CallSummary {
  fn: Fn;
  variants?: { types: Map<string, Type>; summary: CallSummary }[];
  facts: SummaryFact[];
  /** Necessary entry predicates for each observed return/reject path. */
  pathInputs?: Map<string, Expr[]>;
  incompleteInputs?: { inputs: Expr[]; trace: Evidence['coverage_trace'] }[];
  complete: boolean;
  never?: string;
  noReject?: Evidence[];
  bounds: Record<string, [number, number]>;
  rejections?: { expr: Expr; evidence: Evidence[] }[];
  rejectReasons?: string[];
  validRejectReasons?: string[];
}

export interface CallCase {
  value: Value;
  conditions: string[];
  facts: {
    term: string;
    dependencies: string[];
    dependency_scopes?: Record<string, { covered: boolean; required: string; provided: string }>;
  }[];
  event?: 'reject';
  reason?: string;
  gap?: string;
  gapTrace?: Evidence['coverage_trace'];
  missing?: string;
  updates?: Map<string, Value>;
}

type Fact = CallCase['facts'][number];

/** @contract
 * verify: bounded_proved
 * bounds: terms.length=0..3
 * ensure result === (terms.length === 0 ? 'true' : terms.length === 1 ? terms[0] : '(and ' + terms.join(' ') + ')')
 */
function and(terms: string[]): string {
  if (terms.length === 0) return 'true';
  return terms.length === 1 ? terms[0] : `(and ${terms.join(' ')})`;
}

/** @contract
 * ensure result === (term === 'true' ? 'false' : term === 'false' ? 'true' : '(not ' + term + ')')
 */
function not(term: string): string {
  if (term === 'true') return 'false';
  if (term === 'false') return 'true';
  return `(not ${term})`;
}

function bounded(ev: Evidence): boolean {
  return (
    ev.own_level === 'bounded_proved' ||
    (ev.bounds !== null && ev.bounds !== undefined && Object.keys(ev.bounds as object).length > 0)
  );
}

/**
 * @contract
 * verify: bounded_proved
 * bounds: evidence.length=0..2
 * ensure evidence.length !== 0 || result === false
 * ensure evidence.length === 0 || evidence[0].completion || result === false
 */
function usable(evidence: Evidence[]): boolean {
  return (
    evidence.length > 0 &&
    evidence.every(
      (ev) =>
        ev.completion &&
        ev.own_level !== null &&
        ev.policy_result !== 'unknown' &&
        ev.policy_result !== 'violated' &&
        ev.coverage_gaps.length === 0,
    )
  );
}

function premise(term: string, claims: string[], path: string[], provided: string): Fact {
  const dependencies = [...new Set(claims)];
  // Even a total certificate can inherit bounded evidence through its own calls.
  const witness = { covered: true, required: and(path), provided };
  return {
    term,
    dependencies,
    dependency_scopes: Object.fromEntries(dependencies.map((id) => [id, witness])),
  };
}

function withFacts(conditions: string[], facts: Fact[]): string[] {
  return [...conditions, ...facts.map((fact) => fact.term)];
}

// Removing assumptions from an UNSAT query identifies a sufficient set of
// premises. An inconclusive retry keeps the premise and its evidence chain.
async function checkWithFacts(conditions: string[], facts: Fact[], svc: CallServices, loc: Loc) {
  let result = await svc.query(withFacts(conditions, facts), loc);
  let used = facts.slice();
  if (result.status === 'unsat') {
    for (const fact of facts) {
      const rest = used.filter((other) => other !== fact);
      const without = await svc.query(withFacts(conditions, rest), loc);
      if (without.status === 'unsat') {
        used = rest;
        result = without;
      }
    }
  }
  return { result, used: result.status === 'unsat' ? used : [] };
}

function integerTerm(n: number): string {
  return n < 0 ? `(- ${-n})` : String(n);
}

function boundDomain(bounds: CallSummary['bounds'], entry: Map<string, Value>): string | undefined {
  const conditions: string[] = [];
  for (const [key, [lo, hi]] of Object.entries(bounds)) {
    const seq = key.endsWith('.length') ? readPath(entry, key.slice(0, -7)).items : undefined;
    if (seq) {
      if (seq.length < lo || seq.length > hi) return 'false';
      continue;
    }
    const value = readPath(entry, key);
    if (value.sort !== 'Int' || !value.term) return undefined;
    conditions.push(`(<= ${integerTerm(lo)} ${value.term} ${integerTerm(hi)})`);
  }
  return and(conditions);
}

// The type annotation is part of the callee's input domain. In particular a
// literal-typed parameter cannot be instantiated with an arbitrary string.
function typeDomain(value: Value, type: Type, loc: Loc): string | undefined {
  if (value.gap) return undefined;
  if (type.kind === 'Null' || type.kind === 'Undefined')
    return value.type?.kind === type.kind ? 'true' : undefined;
  if (type.kind === 'Seq' && value.items && (type.elements || type.items.length === 1)) {
    if (value.items.some((item) => item.hole)) return undefined;
    if (type.length !== undefined && value.items.length !== type.length) return 'false';
    const domains = value.items.map((item, i) => typeDomain(item, type.elements?.[i] ?? type.items[0], loc));
    return domains.some((x) => x === undefined)
      ? undefined
      : and(domains.filter((x): x is string => x !== undefined && x !== 'true'));
  }
  if (type.kind === 'Option' || type.kind === 'Union') {
    if (type.kind === 'Option' && (type.absent ?? ['Null']).some((k) => k === value.type?.kind))
      return 'true';
    const cases = type.items
      .map((t) => typeDomain(value, t, loc))
      .filter((t): t is string => t !== undefined);
    return cases.includes('true') ? 'true' : cases.length ? '(or ' + cases.join(' ') + ')' : undefined;
  }
  if (type.kind === 'Record') {
    if (!value.fields) return undefined;
    const terms: string[] = [];
    for (const [key, field] of Object.entries(type.fields)) {
      if (!Object.hasOwn(value.fields, key)) return undefined;
      const term = typeDomain(value.fields[key], field, loc);
      if (term === undefined) return undefined;
      if (term !== 'true') terms.push(term);
    }
    return and(terms);
  }
  if (type.kind === 'Literal') {
    const env = new Map([['actual', value]]);
    const choices = type.values
      .map((item) => {
        const op = typeof item === 'boolean' ? 'bool' : typeof item === 'number' ? 'int' : 'str';
        const literal: Expr = { op, value: typeof item === 'number' ? String(item) : item, loc, args: [] };
        return evalExpr({ op: '==', args: [variable('actual', loc), literal], loc }, env, env).term;
      })
      .filter((x): x is string => x !== undefined);
    return choices.length ? `(or ${choices.join(' ')})` : undefined;
  }
  return value.term && value.sort === type.kind ? 'true' : undefined;
}

interface InstantiatedRequire {
  clause: Clause;
  term?: string;
  gap?: string;
  deps: string[];
}

async function checkRequire(
  req: InstantiatedRequire,
  summary: CallSummary,
  frame: CallFrame,
  svc: CallServices,
) {
  const facts = frame.facts ?? [];
  const conditions = [...frame.conditions, ...(frame.preconditions ?? [])];
  const path = withFacts(conditions, facts);
  const loc = frame.loc;
  const identity = {
    judgment: 'call_precondition',
    predicate: req.clause.text,
    source_origin: loc,
    source_map: [req.clause.loc],
    observation_events: ['call'],
    path_condition: and(path),
    applicability: `call to ${summary.fn.symbol} at declared input`,
  };
  const check = req.term ? [...conditions, not(req.term)] : conditions;
  const { result, used } = await checkWithFacts(check, facts, svc, loc);
  const backend = {
    backend_artifact: result.artifact,
    backend_result_artifact: result.resultArtifact,
    tool_versions: { z3: result.version },
  };
  if (!req.term && result.status !== 'unsat') {
    svc.emit({
      ...identity,
      ...backend,
      policy_result: 'unknown',
      coverage_gaps: [req.gap ?? 'Unsupported call precondition'],
    });
    return;
  }
  const dependencies = [...new Set([...req.deps, ...used.flatMap((f) => f.dependencies)])];
  const needed =
    result.status === 'sat'
      ? frame.missing?.filter((m) => m.terms.some((t) => check.some((s) => s.includes(t))))
      : undefined;
  const missing = needed?.length
    ? `Missing call guarantee. Required ${req.clause.text}. Provided ${needed.map((m) => m.provided).join(', ')}`
    : undefined;
  const uncovered = needed?.some((m) => m.provided.includes('outside bounded scope'));
  svc.emit({
    ...identity,
    ...backend,
    dependencies,
    dependency_scopes: Object.assign({}, ...used.map((f) => f.dependency_scopes)),
    own_level:
      result.status === 'unsat'
        ? (svc.proofLevel ??
          (svc.fn.intent === 'bounded_proved' || svc.fn.bounds ? 'bounded_proved' : 'proved'))
        : null,
    policy_result: uncovered
      ? 'unmet'
      : result.status === 'unsat'
        ? 'satisfied'
        : result.status === 'sat'
          ? 'violated'
          : 'unknown',
    counterexample: result.status === 'sat' && !missing ? { inputs: result.values } : null,
    completion: !uncovered && result.status !== 'unknown',
    coverage_gaps: uncovered
      ? [`${missing}; uncovered inputs ${JSON.stringify(result.values)}`]
      : result.status === 'unknown'
        ? [result.reason]
        : [],
    stop_reason: missing ?? result.reason,
  });
}

// Use the same alias-aware field writes as the body executor. Updating a field
// preserves the immutable entry snapshot and forwards the change to aliases.
function postState(summary: CallSummary, e: Expr, entry: Map<string, Value>, svc: CallServices) {
  const current = new Map(entry);
  const updates = new Map<string, Value>();
  let gap: string | undefined;
  if (summary.fn.unsafe || !['pure', 'local_mutation'].includes(summary.fn.effect)) {
    // Callee summaries model distinct parameter objects. Instantiating such a
    // summary on aliased mutable inputs could invalidate even an explicit frame.
    const receivers = new Set<Value['fields']>();
    for (const [index, param] of summary.fn.params.entries()) {
      const actual = entry.get(param.name)!;
      if (actual.items || actual.sequenceLength || actual.entries) {
        gap = 'Unmodeled collection effects at ' + summary.fn.symbol + ' on ' + param.name;
        continue;
      }
      if (!actual.fields || actual.type?.kind !== 'Record') continue;
      if (actual.type.mutable && receivers.has(actual.fields)) {
        gap = `Aliased mutable arguments at call to ${summary.fn.symbol}`;
        continue;
      }
      receivers.add(actual.fields);
      const callerPath = pathName(e.args[index]);
      for (const [key, field] of Object.entries(actual.fields)) {
        if (field.fields || field.items || field.sequenceLength || field.entries) {
          gap = `Unsupported nested heap effects at ${summary.fn.symbol} argument ${param.name}.${key}`;
          continue;
        }
        if (!actual.type.mutable) continue;
        if (!callerPath || !field.type) {
          gap = `Unresolved mutable argument ${param.name} at ${summary.fn.symbol}`;
          continue;
        }
        const fieldType = param.type.kind === 'Record' ? (param.type.fields[key] ?? field.type) : field.type;
        const fresh = svc.terms.fresh(fieldType, `post_${param.name}_${key}`);
        const changed = writePath(current, `${param.name}.${key}`, fresh);
        if (changed.gap) gap = changed.gap;
        updates.set(`${callerPath}.${key}`, fresh);
      }
    }
  }
  return { current, updates, gap };
}

function rejectReasons(summary: CallSummary): string[] {
  if (summary.rejectReasons !== undefined) return [...new Set(summary.rejectReasons)];
  if (summary.fn.unsafe && summary.fn.raises !== undefined) {
    if (summary.fn.raises.trim().toLowerCase() === 'none') return [];
    return [
      ...new Set(
        summary.fn.raises
          .split(/[|,]/)
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ];
  }
  return ['UnknownException'];
}

export async function applyCall(
  e: Expr,
  args: Value[],
  frame: CallFrame,
  svc: CallServices,
): Promise<CallCase[]> {
  const symbol = String(e.value);
  const initialSummary = svc.resolve(symbol);
  let selected = initialSummary;
  const value = svc.terms.fresh(initialSummary?.fn.returns ?? { kind: 'Opaque' }, `call_${symbol}`);
  const gapCase = (gap: string, conditions: string[] = []): CallCase => ({
    value,
    conditions,
    facts: [],
    gap,
  });
  if (!initialSummary) return [gapCase(`OpaqueCall ${symbol}: no verified summary`)];
  const { fn } = initialSummary;
  if (Boolean(fn.async) !== Boolean(e.awaited))
    return [gapCase('Unsupported promise consumption at ' + fn.symbol)];
  if (e.argNames || fn.defaults) {
    const names = e.argNames ?? fn.params.slice(0, args.length).map((p) => p.name);
    if (names.length !== args.length) return [gapCase('Argument count mismatch for ' + fn.symbol)];
    const actuals = new Map(names.map((name, i) => [name, { value: args[i], expr: e.args[i] }]));
    const expressions: Expr[] = [];
    const bound: Value[] = [];
    for (const param of fn.params) {
      const actual = actuals.get(param.name);
      const def = fn.defaults?.[param.name];
      if (def && (!actual || (fn.language === 'typescript' && actual.value.type?.kind === 'Undefined'))) {
        const value = evalExpr(def, new Map(), new Map());
        expressions.push(def);
        bound.push(value);
      } else if (actual) {
        expressions.push(actual.expr);
        bound.push(actual.value);
      } else return [gapCase('Missing argument ' + param.name + ' at ' + fn.symbol)];
    }
    args = bound;
    e = { ...e, args: expressions };
  }
  if (args.length !== fn.params.length) return [gapCase(`Argument count mismatch for ${fn.symbol}`)];
  const entry = new Map(fn.params.map((p, i) => [p.name, args[i]] as const));
  if (initialSummary.variants) {
    const matches = initialSummary.variants.filter(({ types }) =>
      [...types].every(([key, type]) => {
        const actual = entry.get(key)!;
        if (type.kind === 'Seq') return !!actual.items && actual.items.length === type.length;
        if (type.kind === 'Literal' || type.kind === 'Record')
          return JSON.stringify(actual.type) === JSON.stringify(type);
        return actual.sort === type.kind || actual.type?.kind === type.kind;
      }),
    );
    if (matches.length !== 1) return [gapCase('No unique verified input shape at ' + fn.symbol)];
    selected = matches[0].summary;
  }
  const summary = selected!;
  const types = fn.params.map((p, i) => typeDomain(args[i], p.type, e.loc));
  if (types.some((t) => t === undefined))
    return [gapCase(`Unverified argument type at call to ${fn.symbol}`)];
  const typeCondition = and(types.filter((t): t is string => t !== undefined && t !== 'true'));
  const requires = fn.clauses
    .filter((c) => c.kind === 'require')
    .map((clause) => ({
      clause,
      ...purePredicate(clause.expr, entry, entry),
    }));
  const inputFacts = frame.facts ?? [];
  const path = withFacts(frame.conditions, inputFacts);
  const results: CallCase[] = [];
  // Keep branches excluded by earlier calls so later obligations can cite their evidence.
  const independentPath = withFacts(
    frame.conditions,
    inputFacts.filter((fact) => !fact.dependencies.length),
  );
  const reachable = async (conditions: string[]) => {
    if (conditions.includes('false')) return false;
    const result = await svc.query([...independentPath, ...conditions], frame.loc);
    return result.status !== 'unsat';
  };
  // Check each caller obligation on its original incoming path, including paths
  // that violate a different precondition on the very same call.
  if (requires.length && (await reachable(frame.preconditions ?? []))) {
    for (const req of requires) await checkRequire(req, summary, frame, svc);
  }
  if (typeCondition !== 'true' && (await reachable([not(typeCondition)]))) {
    results.push(gapCase(`Input outside the declared parameter types of ${fn.symbol}`, [not(typeCondition)]));
  }
  const input = typeCondition === 'true' ? [] : [typeCondition];
  const unknown = requires.find((req) => !req.term);
  if (unknown) return [...results, gapCase(unknown.gap ?? `Unsupported precondition at ${fn.symbol}`, input)];

  const boundedSummary = fn.intent === 'bounded_proved' || Object.keys(summary.bounds).length > 0;
  const domain = boundDomain(summary.bounds, entry);
  const providedScope = boundedSummary ? JSON.stringify(summary.bounds) : 'declared input types';
  const bindings = fn.params.map((param, i) => `${param.name} = ${display(e.args[i])}`).join(', ');
  const matchedScope = `${fn.symbol}(${bindings}) in ${providedScope}`;
  const scopes =
    domain === undefined
      ? [{ covered: false, conditions: input }]
      : domain === 'true'
        ? [{ covered: true, conditions: input }]
        : [
            { covered: true, conditions: [...input, domain] },
            { covered: false, conditions: [...input, not(domain)] },
          ];
  const states = postState(summary, e, entry, svc);
  // The summary describes record values at the exit, but has no points-to
  // relation for a live mutable object returned to the caller.
  const returned = fn.returns;
  const returnAliasGap =
    returned.kind === 'Record' &&
    args.some((arg) => arg.type?.kind === 'Record' && (arg.type.mutable || returned.mutable))
      ? `Unsupported mutable return alias at ${fn.symbol}`
      : undefined;
  const reasons = rejectReasons(summary);
  const exitCase = (
    event: SummaryFact['event'],
    conditions: string[],
    facts: Fact[],
    reason?: string,
  ): CallCase => ({
    conditions,
    value,
    facts,
    updates: states.updates,
    gap: states.gap ?? (event === 'return' ? returnAliasGap : undefined),
    ...(event === 'reject' ? { event, reason } : {}),
  });
  function inputCondition(conditions: Expr[]): string {
    return and(conditions.flatMap((expr) => purePredicate(expr, entry, entry).term ?? []));
  }
  const eventCase = (
    event: SummaryFact['event'],
    conditions: string[],
    covered: boolean,
    reason?: string,
  ): CallCase => {
    const facts: Fact[] = [];
    const descriptions: string[] = [];
    const current = new Map(states.current);
    if (event === 'return') current.set('result', value);
    const fullPath = [...path, ...conditions];
    for (const fact of summary.facts.filter((f) => f.event === event)) {
      const valid = fact.evidence.filter(
        (ev) => usable([ev]) && (covered || !(boundedSummary || bounded(ev))),
      );
      if (!valid.length) continue;
      const v = purePredicate(fact.expr, current, entry);
      if (!v.term) continue;
      const entryTests = new Map(
        fact.evidence.map((ev) => [ev, inputCondition(summary.pathInputs?.get(ev.claim_id) ?? [])]),
      );
      // A guarantee from only some exits can be used when the caller excludes
      // every other exit. Opaque or local predicates project to true, so an
      // unprojectable sibling stays in the dependency set.
      const add = (certificates: Evidence[]) => {
        const excluded = fact.evidence
          .filter((ev) => !certificates.includes(ev))
          .map((ev) => entryTests.get(ev)!);
        if (excluded.includes('true')) return;
        const term = excluded.length ? `(=> ${and(excluded.map(not))} ${v.term})` : v.term!;
        const f = premise(
          term,
          certificates.map((ev) => ev.claim_id),
          fullPath,
          matchedScope,
        );
        f.dependencies = [...new Set([...f.dependencies, ...v.deps])];
        facts.push(f);
      };
      add(valid);
      if (valid.length > 1) {
        const groups = new Map<string, Evidence[]>();
        for (const ev of valid) {
          const guard = entryTests.get(ev)!;
          groups.set(guard, [...(groups.get(guard) ?? []), ev]);
        }
        if (groups.size > 1) for (const group of groups.values()) add(group);
      }
      descriptions.push(
        display(fact.expr) + (valid.length < fact.evidence.length ? ' on certified paths' : ''),
      );
    }
    const provided = descriptions.length ? descriptions.join(' and ') : 'no applicable guarantees';
    const missing =
      `${fn.symbol} provides ${provided} on ${event}` +
      (covered ? '' : ` outside bounded scope ${providedScope}`);
    return { ...exitCase(event, conditions, facts, reason), missing };
  };
  for (const { covered, conditions } of scopes) {
    if (!(await reachable(conditions))) continue;
    const valid = and(requires.map((req) => req.term!));
    const normalInput = valid === 'true' ? conditions : [...conditions, valid];
    const inSummary = covered || !boundedSummary;
    if (valid === 'true' || (await reachable(normalInput))) {
      const validPath = [...path, ...normalInput];
      if (summary.never && inSummary) {
        results.push(
          exitCase('return', normalInput, [premise('false', [summary.never], validPath, matchedScope)]),
        );
      } else {
        results.push(eventCase('return', normalInput, covered));
      }
      if (
        summary.noReject &&
        inSummary &&
        usable(summary.noReject) &&
        (covered || !summary.noReject.some(bounded))
      ) {
        const excluded = premise(
          'false',
          summary.noReject.map((ev) => ev.claim_id),
          validPath,
          matchedScope,
        );
        results.push(exitCase('reject', normalInput, [excluded], 'UnknownException'));
      } else {
        const validReasons = inSummary ? (summary.validRejectReasons ?? reasons) : ['UnknownException'];
        const possible = !validReasons.length && summary.noReject ? ['UnknownException'] : validReasons;
        for (const reason of possible) results.push(eventCase('reject', normalInput, covered, reason));
      }
      if (!summary.complete && inSummary) {
        for (const possibleGap of summary.incompleteInputs ?? [{ inputs: [], trace: undefined }]) {
          const when = inputCondition(possibleGap.inputs);
          const blocked = gapCase(
            `Incomplete call summary for ${fn.symbol}`,
            when === 'true' ? normalInput : [...normalInput, when],
          );
          blocked.gapTrace = possibleGap.trace;
          results.push(blocked);
        }
      }
    }
    if (valid === 'true') continue;
    const invalid = [...conditions, not(valid)];
    if (!(await reachable(invalid))) continue;
    const certified: { term: string; evidence: Evidence[] }[] = [];
    for (const req of requires) {
      if (!req.clause.reject) continue;
      const certificate = summary.rejections?.find(
        (r) => r.expr === req.clause.expr || display(r.expr) === display(req.clause.expr),
      );
      if (
        certificate &&
        usable(certificate.evidence) &&
        (covered || (!boundedSummary && !certificate.evidence.some(bounded)))
      ) {
        certified.push({ term: req.term!, evidence: certificate.evidence });
      }
    }
    // On a normal exit each rejection certificate independently implies its requirement.
    const allowed = and(certified.map((req) => req.term));
    if (certified.length) {
      const reject = [...conditions, not(allowed)];
      if (await reachable(reject)) {
        const rejectPath = [...path, ...reject];
        const premises = certified.map((req) =>
          premise(
            req.term,
            req.evidence.map((ev) => ev.claim_id),
            rejectPath,
            matchedScope,
          ),
        );
        results.push(exitCase('return', reject, premises));
        for (const reason of reasons.length ? reasons : ['UnknownException'])
          results.push(eventCase('reject', reject, covered, reason));
      }
    }
    const unspecified = allowed === 'true' ? invalid : [...invalid, allowed];
    if (await reachable(unspecified))
      results.push(
        gapCase(
          `Behavior outside the preconditions of ${fn.symbol} has no rejection certificate`,
          unspecified,
        ),
      );
  }
  return results;
}
