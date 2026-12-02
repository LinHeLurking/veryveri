import type { Clause, Evidence, Expr, Fn, Level, Loc, Type } from '../ir.js';
import { evalExpr, readPath, writePath, type Terms, type Value } from './values.js';
import { display, purePredicate, variable } from './guards.js';
import { pathName } from './flow.js';
import { parseOutput, type QueryResult, type SExpr } from './solver.js';

export interface CallFrame {
  conditions: string[];
  loc: Loc;
  facts?: CallCase['facts'];
  preconditions?: string[];
  missing?: { terms: string[]; provided: string }[];
}

export interface CallServices {
  proofLevel?: Level;
  maxStates?: number;
  terms: Terms;
  fn: Fn;
  resolve: (symbol: string) => CallSummary | undefined;
  query: (conditions: string[], loc: Loc, observeInputs?: boolean) => Promise<QueryResult>;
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
  modeledReturns?: Expr[][];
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

// Native array operations introduce guards that have no source-level 'if'.
// Project only formulas about the original input lengths and ordinary iteration.
// Symbols created by the callee cannot become requirements on a caller's entry.
export function projectCollectionConditions(conditions: string[], terms: Terms, loc: Loc): Expr[] {
  const observations = new Map<string, Expr>();
  for (const [name, value] of terms.initial) {
    const length = value.sequenceLength?.term;
    if (length) observations.set(length, { op: 'len', args: [variable(name, loc)], loc });
    const ordinary = terms.inputs[name + '.#ordinarySequence'];
    if (value.sequenceLookup && ordinary)
      observations.set(ordinary, { op: 'ordinarySequence', args: [variable(name, loc)], loc });
  }
  if (!observations.size) return [];
  function lower(node: SExpr): Expr | undefined {
    if (typeof node === 'string') {
      if (/^\d+$/.test(node)) return { op: 'int', value: node, args: [], loc };
      return observations.get(node);
    }
    const [op, ...children] = node;
    if (typeof op !== 'string') return;
    const args = children.map(lower);
    if (!args.every((arg): arg is Expr => arg !== undefined)) return;
    if (op === 'not' && args.length === 1) return { op, args, loc };
    if (['and', 'or', '+'].includes(op) && args.length)
      return args.reduce((left, right) => ({ op, args: [left, right], loc }));
    if (['=', '<', '>', '<=', '>='].includes(op) && args.length === 2)
      return { op: op === '=' ? '==' : op, args, loc };
  }
  const symbols = [...observations.keys()];
  const projected: Expr[] = [];
  for (const condition of conditions) {
    if (!symbols.some(name => condition.includes(name))) continue;
    const parsed = parseOutput(condition);
    const expr = parsed.length === 1 ? lower(parsed[0]) : undefined;
    if (expr) projected.push(expr);
  }
  return projected;
}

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
function typeDomain(value: Value, type: Type, loc: Loc, inputs: WeakSet<Value>, language: Fn['language']): string | undefined {
  if (value.gap) return undefined;
  // A forwarded entry record still has its declared type, including opaque fields
  // that this call never reads. Heap writes rebuild records and lose this identity.
  if (type.kind === 'Record' && inputs.has(value) && JSON.stringify(value.type) === JSON.stringify(type))
    return 'true';
  if (type.kind === 'Null' || type.kind === 'Undefined')
    return value.type?.kind === type.kind ? 'true' : undefined;
  if (type.kind === 'Map' && type.items.length===2 && type.items.every(t=>t.kind==='String')) {
    if (value.stringLookup && value.type?.kind === 'Map' && Boolean(type.stringDictionary) === Boolean(value.type.stringDictionary)) return 'true';
    if (type.stringDictionary && value.plain && value.fields && Object.values(value.fields).every(v=>v.sort==='String')) return 'true';
  }
  if (
    (type.kind === 'Map' || type.kind === 'Set') && value.type?.kind === type.kind &&
    !type.stringDictionary && !value.type.stringDictionary && value.entries &&
    type.items.length === (type.kind === 'Map' ? 2 : 1)
  ) {
    const domains: string[] = [];
    for (const entry of value.entries) {
      const key = typeDomain(entry.key, type.items[0], loc, inputs, language);
      const item = type.kind === 'Map' && !entry.deleted
        ? typeDomain(entry.value, type.items[1], loc, inputs, language) : 'true';
      if (key === undefined || item === undefined) return undefined;
      if (key !== 'true') domains.push(key);
      if (item !== 'true') domains.push(item);
    }
    return and(domains);
  }
  if (type.kind === 'Seq' && type.pythonList && !(value.type?.kind === 'Seq' && value.type.pythonList))
    return undefined;
  if (
    type.kind === 'Seq' &&
    value.sequenceLength &&
    value.type?.kind === 'Seq' &&
    type.length === undefined &&
    !type.elements &&
    !value.type.elements &&
    type.items.length === 1 &&
    JSON.stringify(value.type.items) === JSON.stringify(type.items)
  )
    return 'true';
  if (type.kind === 'Seq' && value.items && (type.elements || type.items.length === 1)) {
    if (value.items.some((item) => item.hole)) return undefined;
    if (type.length !== undefined && value.items.length !== type.length) return 'false';
    const domains = value.items.map((item, i) =>
      typeDomain(item, type.elements?.[i] ?? type.items[0], loc, inputs, language),
    );
    return domains.some((x) => x === undefined)
      ? undefined
      : and(domains.filter((x): x is string => x !== undefined && x !== 'true'));
  }
  if (type.kind === 'Option' || type.kind === 'Union') {
    if (type.kind === 'Option' && (type.absent ?? ['Null']).some((k) => k === value.type?.kind))
      return 'true';
    const cases = type.items
      .map((t) => typeDomain(value, t, loc, inputs, language))
      .filter((t): t is string => t !== undefined);
    return cases.includes('true') ? 'true' : cases.length ? '(or ' + cases.join(' ') + ')' : undefined;
  }
  if (type.kind === 'Record') {
    if (!value.fields) return undefined;
    if (
      (type.syntaxKind !== undefined || type.astClass !== undefined) &&
      (value.type?.kind !== 'Record' ||
        value.type.syntaxKind !== type.syntaxKind ||
        value.type.astClass !== type.astClass ||
        JSON.stringify(value.type.excludedAstClasses) !== JSON.stringify(type.excludedAstClasses) ||
        JSON.stringify(value.type.excludedKinds) !== JSON.stringify(type.excludedKinds))
    )
      return undefined;
    const terms: string[] = [];
    for (const [key, field] of Object.entries(type.fields)) {
      if (!Object.hasOwn(value.fields, key)) {
        if (value.plain && !(key in Object.prototype) && field.kind === 'Option' && field.absent?.includes('Undefined')) continue;
        return undefined;
      }
      const term = typeDomain(value.fields[key], field, loc, inputs, language);
      if (term === undefined) return undefined;
      if (term !== 'true') terms.push(term);
    }
    return and(terms);
  }
  if (type.kind === 'Literal') {
    const env = new Map([['actual', value]]);
    const choices = type.values
      .map((item) => {
        const op = typeof item === 'number' ? (language === 'python' ? 'int' : 'float') :
          typeof item === 'boolean' ? 'bool' : 'str';
        const literal: Expr = { op, value: typeof item === 'number' ? String(item) : item, loc, args: [] };
        return evalExpr({ op: '==', args: [variable('actual', loc), literal], loc }, env, env, { language }).term;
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
      if (actual.borrowedElement || actual.items || actual.sequenceLength || actual.entries || actual.mapCardinality || actual.stringLookup) {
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
        if (field.fields || field.items || field.sequenceLength || field.entries || field.mapCardinality || field.stringLookup) {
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

function singleReturn(fn?: Fn): Expr | undefined {
  if (!fn || fn.async || fn.unsafe || fn.body.length !== 1 || fn.body[0].kind !== 'return') return;
  return fn.body[0].expr;
}

// A literal with fixed keys has a known representation even if its function
// has no return annotation. Allocate independent field symbols and let the
// verified postconditions constrain them. A borrowed mutable payload needs
// alias information and keeps the original opaque result.
function callResult(fn: Fn | undefined, label: string, svc: CallServices): Value {
  const declared = fn?.returns ?? { kind: 'Opaque' };
  const record = singleReturn(fn);
  if (!fn || !['Opaque', 'Unknown', 'Map'].includes(declared.kind) ||
      !record || !['dict', 'record'].includes(record.op) ||
      !record.args.every(field => field.op === 'fieldInit' && field.value !== '__proto__'))
    return svc.terms.fresh(declared, label);
  const fields = new Map<string, Value>();
  const initializers: Expr[] = [];
  for (const field of record.args) {
    const rhs = field.args[0];
    const slot = String(field.value);
    const parameter = rhs.op === 'var' ? fn.params.find(param => param.name === rhs.value) : undefined;
    let type = parameter?.type;
    const producer = rhs.op === 'call' ? singleReturn(svc.resolve(String(rhs.value))?.fn) : rhs;
    if (producer && ['arrayFrom', 'sequence'].includes(producer.op))
      type = { kind: 'Seq', items: [{ kind: 'Opaque' }], pythonList: fn.language === 'python' };
    else if (!type || !['String', 'Bool', 'Int', 'Float64'].includes(type.kind))
      return svc.terms.fresh(declared, label);
    const name = '#field' + initializers.length;
    fields.set(name, svc.terms.fresh(type, label + '.' + slot));
    initializers.push({ ...field, args: [variable(name, field.loc)] });
  }
  return evalExpr({ ...record, args: initializers }, fields, fields, { language: fn.language });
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
  let resultValue: Value | undefined;
  const result = () => (resultValue ??= callResult(initialSummary?.fn, `call_${symbol}`, svc));
  const gapCase = (gap: string, conditions: string[] = []): CallCase => ({
    value: result(),
    conditions,
    facts: [],
    gap,
  });
  if (!initialSummary) return [gapCase(`OpaqueCall ${symbol}: no verified summary`)];
  const { fn } = initialSummary;
  if (Boolean(fn.async) !== Boolean(e.awaited))
    return [gapCase('Unsupported promise consumption at ' + fn.symbol)];
  // A field such as row.text?: string has both a payload and an absence tag.
  // Bind the matching certificate under each tag, including the omitted/default
  // value path. The original caller still sees the symbolic field on both exits.
  const variants = initialSummary.variants;
  const choices = args.map((arg) => arg.alternatives);
  const slot = choices.findIndex((options) => options !== undefined);
  if (slot >= 0) {
    const count = choices.reduce((product, options) => product * (options?.length ?? 1), 1);
    if (count > Math.min(svc.maxStates ?? 64, 64))
      return [gapCase('Call input shape budget exceeded at ' + fn.symbol)];
    const exits: CallCase[] = [];
    for (const { condition, value: member } of choices[slot]!) {
      const actuals = args.slice();
      actuals[slot] = args[slot].deps.length
        ? { ...member, deps: [...new Set([...args[slot].deps, ...member.deps])] }
        : member;
      const branch = { ...frame, conditions: [...frame.conditions, condition] };
      for (const exit of await applyCall(e, actuals, branch, svc)) {
        exits.push({ ...exit, conditions: [condition, ...exit.conditions] });
      }
    }
    return exits;
  }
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
        const value = evalExpr(def, new Map(), new Map(), { language: fn.language });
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
  let variantTypes: Map<string, Type> | undefined;
  if (variants) {
    const matches = variants.filter(({ types }) =>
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
    variantTypes = matches[0].types;
  }
  const summary = selected!;
  const inputs = svc.terms.entryRecords;
  const types = fn.params.map((p, i) => {
    // A mutable tag can change after shape selection. Check the fields used by
    // the selected record certificate before importing any of its guarantees.
    const variant = variantTypes?.get(p.name);
    const type = variant?.kind === 'Record' && p.type.kind !== 'TypeScriptNode' && p.type.kind !== 'PythonAST'
      ? variant : p.type;
    return typeDomain(args[i], type, e.loc, inputs, fn.language);
  });
  if (types.some((t) => t === undefined))
    return [gapCase(`Unverified argument type at call to ${fn.symbol}`)];
  const typeCondition = and(types.filter((t): t is string => t !== undefined && t !== 'true'));
  const requires = fn.clauses
    .filter((c) => c.kind === 'require')
    .map((clause) => ({
      clause,
      ...purePredicate(clause.expr, entry, entry, fn.language),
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
    const result = await svc.query([...independentPath, ...conditions], frame.loc, false);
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
  const value = result();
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
    return and(conditions.flatMap((expr) => purePredicate(expr, entry, entry, fn.language).term ?? []));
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
      const v = purePredicate(fact.expr, current, entry, fn.language);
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
        // Incomplete paths are emitted below as gaps. A modeled normal return
        // can only occur on the union of the recorded normal input conditions.
        const returns = inSummary ? summary.modeledReturns?.map(inputCondition) : undefined;
        if (!returns || returns.includes('true')) results.push(eventCase('return', normalInput, covered));
        else if (returns.length) {
          const when = returns.length === 1 ? returns[0] : '(or ' + returns.join(' ') + ')';
          results.push(eventCase('return', [...normalInput, when], covered));
        }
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
