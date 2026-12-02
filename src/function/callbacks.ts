import type { Expr, Fn, Type } from '../ir.js';
import { evalExpr, type Value } from './values.js';
import type { CallSummary } from './calls.js';

export const callbackMethods = new Set([
  'map',
  'flatMap',
  'filter',
  'some',
  'every',
  'find',
  'findIndex',
  'forEach',
  'firstMatch',
]);

export function lambdaNames(callback: Expr): string[] {
  return callback.argNames ?? [String(callback.value)];
}

// Bind lexical callback parameters in private slots. A callee's captured variable may have the same
// source name as a parameter. It must still resolve against the enclosing function's environment.
export function bindLambda(expr: Expr, slots: Map<string, string>): Expr {
  if (expr.op === 'var' && slots.has(String(expr.value)))
    return { ...expr, value: slots.get(String(expr.value)) };
  if (['ite', 'callbackIf'].includes(expr.op) && expr.args[0].op === 'bool') {
    return bindLambda(expr.args[expr.args[0].value ? 1 : 2], slots);
  }
  if (expr.op === 'lambda' || expr.op === 'closure') {
    slots = new Map(slots);
    for (const name of lambdaNames(expr)) slots.delete(name);
  }
  return {
    ...expr,
    op: expr.op === 'ite' ? 'callbackIf' : expr.op,
    args: expr.args.map((arg) => bindLambda(arg, slots)),
  };
}

export function booleanValue(value: boolean, deps: string[] = []): Value {
  return { type: { kind: 'Bool' }, sort: 'Bool', term: String(value), deps };
}

export function seqType(e: Expr, language: Fn['language']): Type {
  return e.type?.kind === 'Seq' ? e.type : { kind: 'Seq', items: [], pythonList: language === 'python' };
}

const projectionOps = new Set([
  'var',
  'str',
  'bool',
  'int',
  'float',
  'null',
  'undefined',
  'field',
  'record',
  'dict',
  'fieldInit',
  'sequence',
  '==',
  '!=',
  '+',
  '-',
  '*',
  '<',
  '>',
  '<=',
  '>=',
  'not',
  'neg',
  'typeof',
]);

/** A local binding can hold an intermediate read without mutating the argument or its referent. */
export function readOnlyCallback(fn: Fn): boolean {
  if (fn.unsafe || fn.async || fn.captures) return false;
  if (fn.effect === 'pure') return true;
  if (fn.effect !== 'local_mutation') return false;
  const read = (e: Expr): boolean =>
    (projectionOps.has(e.op) ||
      ['index', 'ite', 'and', 'or', 'jsAnd', 'jsOr', 'coalesce', 'pyDictGet'].includes(e.op)) &&
    e.args.every(read);
  const block = (statements: Fn['body']): boolean =>
    statements.every(
      (s) =>
        ['return', 'if', 'assign', 'raise', 'pass'].includes(s.kind) &&
        (!s.target || !s.target.includes('.')) &&
        (!s.expr || read(s.expr)) &&
        block(s.body ?? []) &&
        block(s.otherwise ?? []),
    );
  return block(fn.body);
}

/** A concrete dictionary argument can refine an incomplete summary for a mapping lookup. */
export function hasConcreteDictionary(value:Value,type:Type):boolean {
  if (type.kind==='Map' && type.items.length===2 && type.items.every(t=>t.kind==='String'))
    return type.stringDictionary ? !!value.plain && !!value.fields : !!value.entries;
  return type.kind==='Record' && !!value.fields && Object.entries(type.fields).some(([key,child]) =>
    value.fields![key] && hasConcreteDictionary(value.fields![key],child));
}

/** The trial for one arbitrary element may only evaluate pure operations. No trial path escapes. */
export function projectionCoverage(
  body: Expr,
  env: Map<string, Value>,
  old: Map<string, Value>,
  caller: string,
  language: Fn['language'],
  resolve: (symbol: string) => CallSummary | undefined,
) {
  const trace: { symbol: string; loc: Expr['loc']; reason: string }[] = [];
  const claims = new Set<string>();
  let calls = false;
  let readOnly = true;
  function inspect(e: Expr) {
    if (e.op === 'lambda') return;
    if (e.op === 'call') {
      calls = true;
      const symbol = String(e.value);
      const summary = resolve(symbol);
      if (!summary || !readOnlyCallback(summary.fn)) readOnly = false;
      const exits = summary?.facts.filter((f) => f.event === 'return').flatMap((f) => f.evidence) ?? [];
      // Limit this transfer to an unconditional unbounded return certificate. Other call-site
      // obligations must be checked at an actual iteration with its exception and effect paths.
      if (
        !summary ||
        !summary.complete ||
        summary.fn.unsafe ||
        summary.fn.async ||
        !readOnlyCallback(summary.fn) ||
        summary.fn.captures ||
        summary.variants ||
        summary.never ||
        summary.noReject ||
        summary.rejectReasons?.length !== 0 ||
        Object.keys(summary.bounds).length ||
        summary.fn.clauses.some((clause) => clause.kind === 'require') ||
        !exits.length ||
        !exits.every(
          (ev) =>
            ev.completion &&
            ev.own_level === 'proved' &&
            !ev.dependencies.length &&
            !ev.coverage_gaps.length &&
            ev.policy_result !== 'violated' &&
            ev.policy_result !== 'unknown',
        )
      ) {
        trace.push({
          symbol,
          loc: e.loc,
          reason: 'Callback call needs an unconditional pure return summary for every element',
        });
        for (const blocked of summary?.incompleteInputs ?? [])
          for (const frame of blocked.trace ?? []) {
            if (
              !trace.some(
                (t) =>
                  t.symbol === frame.symbol && t.loc.line === frame.loc.line && t.reason === frame.reason,
              )
            )
              trace.push(frame);
          }
      } else {
        for (const ev of exits) claims.add(ev.claim_id);
      }
    } else if (e.op === 'update' || e.op === 'recordSpread') {
      if (!evalExpr(e.args[0], env, old, { language }).plain)
        trace.push({
          symbol: caller,
          loc: e.loc,
          reason:
            'An input object spread needs ordinary own properties; getters or proxy traps can execute code',
        });
    } else if (!projectionOps.has(e.op)) {
      // Conditional evaluation must use the concrete element to preserve short circuiting.
      if (!['and','or','jsAnd','jsOr','callbackIf','len','length'].includes(e.op)) readOnly = false;
      trace.push({
        symbol: caller,
        loc: e.loc,
        reason: 'Operation ' + e.op + ' needs element-by-element evaluation',
      });
    }
    for (const arg of e.args) inspect(arg);
  }
  inspect(body);
  return { calls, readOnly, claims: [...claims], trace };
}

export function containsCollection(v: Value, entries: Value['entries']): boolean {
  return (
    v.entries === entries ||
    v.viewOf?.entries === entries ||
    [
      ...Object.values(v.fields ?? {}),
      ...(v.items ?? []),
      ...(v.entries ?? []).map((entry) => entry.value),
    ].some((child) => containsCollection(child, entries))
  );
}
