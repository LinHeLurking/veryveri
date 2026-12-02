import type { Clause, Expr, Fn } from '../ir.js';
import { type Guard, type Path, pathName } from './flow.js';
import { parseOutput, type SExpr } from './solver.js';
import { evalExpr, readPath, type Terms, type Value } from './values.js';

export function variable(path: string, loc: Expr['loc']): Expr {
  const [root, ...rest] = path.split('.');
  return rest.reduce<Expr>((base, value) => ({ op: 'field', value, args: [base], loc }), {
    op: 'var',
    value: root,
    args: [],
    loc,
  });
}
export function display(e: Expr): string {
  const name = pathName(e);
  if (name !== undefined) return name;
  if (e.op === 'str') return JSON.stringify(e.value);
  if (!e.args.length) return String(e.value ?? e.op);
  if (e.args.length === 2) return `(${display(e.args[0])} ${e.op} ${display(e.args[1])})`;
  return `${e.op}(${e.args.map(display).join(', ')})`;
}
// Only use facts established by the actual execution path. In particular a comparison in
// one arm of a disjunction says nothing about the other arm.
function pathTruth(conditions: readonly string[]): (term:string)=>boolean|undefined {
  const facts = new Set<string>();
  const exact = new Map<string,bigint>();
  const render = (e:SExpr):string => typeof e==='string' ? e : '('+e.map(render).join(' ')+')';
  const integer = (e:SExpr):bigint|undefined => {
    if (typeof e==='string' && /^\d+$/.test(e)) return BigInt(e);
    if (Array.isArray(e) && e.length===2 && e[0]==='-' && typeof e[1]==='string' && /^\d+$/.test(e[1]))
      return -BigInt(e[1]);
  };
  const remember = (e:SExpr) => {
    if (Array.isArray(e) && e[0]==='and') {e.slice(1).forEach(remember);return;}
    if (Array.isArray(e) && e[0]==='not' && Array.isArray(e[1])) {
      const inner = e[1];
      if (inner[0] === 'not' && inner.length === 2) { remember(inner[1]); return; }
      if (inner[0] === 'and' && inner.length === 2) { remember(['not',inner[1]]); return; }
    }
    facts.add(render(e));
    if (Array.isArray(e) && e[0]==='=' && e.length===3 && typeof e[1]==='string') {
      const v=integer(e[2]);
      if (v!==undefined) exact.set(e[1],v);
    }
  };
  const test = (e:SExpr):boolean|undefined => {
    const text=render(e);
    if (text==='true' || facts.has(text)) return true;
    if (text==='false' || facts.has('(not '+text+')')) return false;
    if (!Array.isArray(e)) return;
    if (e[0]==='not') {const v=test(e[1]);return v===undefined ? undefined : !v;}
    if (e[0]==='and' || e[0]==='or') {
      const values=e.slice(1).map(test), short=e[0]==='or';
      return values.includes(short) ? short : values.includes(undefined) ? undefined : !short;
    }
    const num=(arg:SExpr) => integer(arg) ?? (typeof arg==='string' ? exact.get(arg) : undefined);
    if (e.length!==3) return;
    const a=num(e[1]), b=num(e[2]);
    if (a===undefined || b===undefined) return;
    switch(e[0]) {
      case '=': return a===b;
      case 'distinct': return a!==b;
      case '<': return a<b;
      case '<=': return a<=b;
      case '>': return a>b;
      case '>=': return a>=b;
    }
  };
  let loaded=false;
  return term => {
    if (!loaded) {conditions.flatMap(parseOutput).forEach(remember);loaded=true;}
    return test(parseOutput(term)[0]);
  };
}
export function purePredicate(e: Expr, env: Map<string, Value>, old: Map<string, Value>, language: Fn['language'], pathConditions?: readonly string[]): Value {
  let partial = false;
  const value = evalExpr(e, env, old, {
    language,pathConditions,
    pathTruth:pathConditions?.length ? pathTruth(pathConditions) : undefined,
    division: (_expr, divisor, when) => {
      const term = divisor.term;
      if (!term || divisor.sort !== 'Int') { partial = true; return; }
      // An operation reached through a logical operand or conditional branch
      // inherits the guards of that operand in addition to the execution path.
      const known = pathTruth([...(pathConditions ?? []), ...when]);
      if (known(`(= ${term} 0)`) !== false && known(`(distinct ${term} 0)`) !== true &&
          known(`(> ${term} 0)`) !== true && known(`(< ${term} 0)`) !== true) partial = true;
    },
  });
  if (partial) return { gap: 'partial arithmetic in contract or guard requires a definedness proof', deps: [] };
  return value.sort === 'Bool' ? value : { gap: value.gap ?? 'predicate is not boolean', deps: value.deps };
}
const same = (a: Value, b: Value) => (!!a.term && a.term === b.term) || (!!a.fields && a.fields === b.fields);
function findName(v: Value, env: Map<string, Value>): string | undefined {
  function search(path: string, item: Value): string | undefined {
    if (same(v, item)) return path;
    for (const [k, field] of Object.entries(item.fields ?? {})) {
      const match = search(`${path}.${k}`, field);
      if (match) return match;
    }
    return undefined;
  }
  for (const [name, item] of env) {
    const found = search(name, item);
    if (found) return found;
  }
}
/** Re-express a source guard using the values actually checked at the observation event. */
export function project(g: Guard, p: Path, terms: Terms, entry = false, preferResult = true): Expr | undefined {
  const params = new Map([...p.env].filter(([k]) => terms.initial.has(k)));
  function walk(e: Expr): Expr | undefined {
    if (['int', 'bool', 'str'].includes(e.op)) return e;
    const path = pathName(e);
    const v = evalExpr(e, g.env, terms.initial, { language: terms.language });
    if (path && !entry) {
      const [root, ...fields] = path.split('.');
      const saved = p.snapshots.get(root);
      if (saved && same(v, readPath(terms.initial, [saved, ...fields].join('.'))))
        return { op: 'old', args: [variable([saved, ...fields].join('.'), e.loc)], loc: e.loc };
    }
    if (!entry && preferResult && p.status === 'return' && p.result) {
      const name = findName(v, new Map([['result', p.result]]));
      if (name) return variable(name, e.loc);
    }
    if (path) {
      const env = entry ? terms.initial : params;
      const name = same(v, readPath(env, path)) ? path : findName(v, env);
      return name ? variable(name, e.loc) : undefined;
    }
    if (!e.args.length || ['call', 'old', 'unsupported'].includes(e.op)) return undefined;
    const args = e.args.map(walk);
    return args.every((x): x is Expr => !!x) ? { ...e, args } : undefined;
  }
  return walk(g.expr);
}
export class GuardMatcher {
  readonly old: Map<string, Value>;
  readonly exit: Map<string, Value>;
  constructor(
    private terms: Terms,
    fn: Fn,
  ) {
    this.old = terms.initial;
    this.exit = new Map(fn.params.map((p) => [p.name, terms.fresh(p.type, `exit_${p.name}`)]));
    this.exit.set('result', terms.fresh(fn.returns, 'exit_result'));
  }
  async match(
    p: Path,
    c: Clause,
    check: (
      conditions: string[],
      loc: Expr['loc'],
    ) => Promise<{ status: string; artifact: string | null; version: string; reason: string }>,
  ) {
    const entry = c.kind === 'require';
    const env = entry ? this.old : this.exit;
    const target = purePredicate(c.expr, env, this.old, this.terms.language);
    if (!target.term) return;
    const guards = p.guards
      .filter((g) => !entry || g.entry)
      .flatMap((g) => {
        const mapped = project(g, p, this.terms, entry, /\bresult\b/.test(display(c.expr)));
        const term = mapped && purePredicate(mapped, env, this.old, this.terms.language).term;
        return term ? [{ g, term }] : [];
      });
    if (!guards.length) return;
    // Exclude tautologies: an unrelated executable check cannot certify a clause.
    if ((await check([`(not ${target.term})`], c.loc)).status !== 'sat') return;
    const checked = await check([...guards.map((g) => g.term), `(not ${target.term})`], c.loc);
    return checked.status === 'unsat' ? { checked, locations: guards.map(({ g }) => g.expr.loc) } : undefined;
  }
}
