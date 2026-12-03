import type { Expr, Fn, Loc, Stmt, Type } from '../../ir.js';
import type { AssertionGoal, PropertyProgram } from '../ir.js';
import { digest } from '../../report.js';

const bool: Type = { kind: 'Bool' };
const integer: Type = { kind: 'Int' };
const seq = (item: Type): Type => ({ kind: 'Seq', items: [item] });
const stop = (msg: string): never => { throw Error(msg); };
const item = (t: Type): Type => t.kind === 'Seq' && t.items.length === 1 ? t.items[0] : stop('Expected a homogeneous sequence');
const eqScalar = (t: Type): boolean => ['Int', 'Bool', 'String'].includes(t.kind);

interface Term { op: string; args: Term[]; type: Type; value?: string; loc: Loc }
interface Definition { fn: Fn; name: string; body: Term }
export interface GoalModel { goal: AssertionGoal; predicate: Term; requires: Term[]; summary?: string; locations: Loc[]; symbols: string[] }
export interface Summary { target: string; theorem: string; id: string; index: number }
export interface Application {
  theorem: string; claim: string; index: number; symbol: string; arguments: string[];
  substitution: { parameter: string; actual: string; type: Type }[]; loc: Loc; at: string;
}
export interface UnsafePremise {
  model: GoalModel;
  index: number;
  claim: string;
}
export interface UnsafeBinding { source: UnsafePremise; guards: number[] }
export interface UnsafeUse {
  index: number;
  claim: string;
  parameter: string;
  proposition: string;
  guards: number[];
  loc: Loc;
}
export interface Generated {
  unsafeUses: UnsafeUse[];
  statement: string;
  declarations: Map<string, string>;
  applications: Application[];
  theorem: string;
}

/** Validate the supported value fragment before simplification, including otherwise-unused statements. */
export class LeanModel {
  private records = new Map<string, string>();
  private defs = new Map<string, Definition>();
  private active = new Set<string>();
  private fns = new Map<string, Fn>();
  private locations: Loc[] = [];
  private remaining = 0;
  private spend() { if (--this.remaining < 0) stop('Lean slice expansion limit exceeded'); }
  constructor(readonly program: PropertyProgram) {
    for (const f of program.functions) {
      if (this.fns.has(f.symbol)) stop(`Ambiguous function ${f.symbol}`);
      this.fns.set(f.symbol, f);
    }
  }
  private type(t: Type): string {
    switch (t.kind) {
      case 'Int': return 'Int';
      case 'Bool': return 'Bool';
      // Identity-only strings: every UTF-16 code-unit sequence or Python code-point sequence embeds here.
      case 'String': return '(List Nat)';
      case 'Float64': return '(BitVec 64)'; // inert record payload only
      case 'Seq':
        if (t.length !== undefined || t.elements !== undefined) stop('Unsupported fixed-length sequence domain');
        return `(List ${this.type(item(t))})`;
      case 'Record': {
        const fields = Object.keys(t.fields).sort();
        if (!fields.length || t.astClass || t.syntaxKind !== undefined) stop('Unsupported record schema');
        const members = fields.map((field, i) => `  field${i} : ${this.type(t.fields[field])}`);
        const name = `VVRec_${digest(JSON.stringify([fields, members])).slice(0, 24)}`;
        this.records.set(name, `structure ${name} where\n${members.join('\n')}\n  deriving Inhabited`);
        return name;
      }
      default: return stop(`Unsupported Lean type ${t.kind}`);
    }
  }
  private same(a: Type, b: Type) { if (this.type(a) !== this.type(b)) stop('Incompatible value types in Lean slice'); }
  private bind(params: Fn['params'], loc: Loc): Map<string, Term> {
    const bindings = new Map<string, Term>();
    params.forEach(({name, type}, i) => {
      if (bindings.has(name)) stop('Duplicate parameter');
      this.type(type);
      bindings.set(name, { op: 'param', args: [], type, value: `x${i}`, loc });
    });
    return bindings;
  }
  private fn(symbol: string): Definition {
    const cached = this.defs.get(symbol);
    if (cached) return cached;
    const fn = this.fns.get(symbol) ?? stop(`Unresolved native call ${symbol}`);
    if (this.active.has(symbol) || this.active.size >= 64) stop('Recursive or over-depth call slice');
    if (fn.language !== this.program.language || fn.unsafe || fn.async || fn.receiver || fn.captures?.length || fn.assumptions?.length || fn.effect !== 'pure')
      stop(`Unsupported call effects or trust on ${symbol}`);
    this.active.add(symbol);
    try {
      const body = this.body(fn.body, this.bind(fn.params, fn.loc), fn.returns);
      this.same(body.type, fn.returns);
      const def = { fn, name: `vvFn_${digest(symbol).slice(0, 24)}`, body };
      this.defs.set(symbol, def);
      return def;
    } finally { this.active.delete(symbol); }
  }
  private body(stmts: Stmt[], env: Map<string, Term>, returns: Type): Term {
    for (const [i, stmt] of stmts.entries()) {
      this.spend();
      this.locations.push(stmt.loc);
      if (stmt.kind === 'return' && stmt.expr) return this.expr(stmt.expr, env, returns);
      if (stmt.kind === 'assign' && stmt.target && !stmt.target.includes('.') && stmt.expr) {
        env.set(stmt.target, this.expr(stmt.expr, env));
      } else if (stmt.kind === 'if' && stmt.expr) {
        const cond = this.expr(stmt.expr, env);
        this.same(cond.type, bool);
        const tail = stmts.slice(i + 1);
        return { op: 'ite', type: returns, loc: stmt.loc, args: [cond,
          this.body([...(stmt.body ?? []), ...tail], new Map(env), returns),
          this.body([...(stmt.otherwise ?? []), ...tail], new Map(env), returns)] };
      } else if (stmt.kind !== 'pass') stop(stmt.reason ?? `Unsupported production statement ${stmt.kind}`);
    }
    return stop('Missing return in Lean slice');
  }
  private expr(e: Expr, env: Map<string, Term>, expected?: Type): Term {
    this.spend();
    this.locations.push(e.loc);
    if (e.argNames?.some(Boolean) || e.awaited) stop('Unsupported call argument binding');
    const v = e.value;
    const arity = (n: number) => { if (e.args.length !== n) stop(`Invalid arity for ${e.op}`); };
    const term = (op: string, type: Type, args: Term[], value?: string): Term => ({ op, type, args, value, loc: e.loc });
    if (e.op === 'var') { arity(0); return env.get(String(v)) ?? stop('Unbound variable'); }
    if (e.op === 'every' || e.op === 'some') {
      arity(3);
      const rows = this.expr(e.args[0], env);
      const element = item(rows.type);
      const binder = e.args[1];
      if (binder.op !== 'binder' || binder.args.length || typeof binder.value !== 'string' ||
          !binder.type || env.has(binder.value)) return stop('Invalid or shadowed predicate binder');
      this.same(element, binder.type);
      const bound: Term = { op: 'bound', args: [], type: element, loc: binder.loc };
      const body = this.expr(e.args[2], new Map(env).set(binder.value, bound));
      this.same(body.type, bool);
      return term(e.op, bool, [rows, bound, body]);
    }
    if (e.op === 'sequence') {
      const t = expected?.kind === 'Seq' ? expected : e.type;
      if (!t || t.kind !== 'Seq') return stop('Sequence element type unavailable');
      const el = item(t);
      const args = e.args.map(arg => this.expr(arg, env, el));
      args.forEach(arg => this.same(arg.type, el));
      return term('sequence', t, args);
    }
    if (e.op === 'ite') {
      arity(3);
      const guard = this.expr(e.args[0], env);
      this.same(guard.type, bool);
      const yes = this.expr(e.args[1], env, expected);
      const no = this.expr(e.args[2], env, yes.type);
      this.same(yes.type, no.type);
      return term('ite', yes.type, [guard, yes, no]);
    }
    if (e.op === 'cardinality') {
      arity(1);
      const set = e.args[0];
      if (set.op !== 'toSet' || set.args.length !== 1) stop('Expected a native set materialization');
      const keys = set.args[0];
      if (keys.op === 'indexed') {
        if (keys.args.length !== 1) stop('Invalid enumeration');
        const rows = this.expr(keys.args[0], env);
        item(rows.type);
        return term('length', integer, [rows]); // each positional key is distinct by construction
      }
      const xs = this.expr(keys, env);
      if (!eqScalar(item(xs.type))) stop('Unsupported set key equality');
      return term('cardinality', integer, [xs]);
    }
    if (e.op === 'call') {
      const def = this.fn(String(v));
      arity(def.fn.params.length);
      const args = e.args.map((arg, i) => this.expr(arg, env, def.fn.params[i].type));
      args.forEach((arg, i) => this.same(arg.type, def.fn.params[i].type));
      return term('call', def.fn.returns, args, def.fn.symbol);
    }
    const args = e.args.map(arg => this.expr(arg, env));
    switch (e.op) {
      case 'length': arity(1); item(args[0].type); return term('length', integer, args);
      case 'nodup': arity(1); if (!eqScalar(item(args[0].type))) stop('Unsupported key equality'); return term('nodup', bool, args);
      case 'field': case 'project': case 'tableValues': {
        arity(1);
        const row = e.op === 'field' ? args[0].type : item(args[0].type);
        if (e.op === 'tableValues' && v === undefined) return args[0];
        if (row.kind !== 'Record' || typeof v !== 'string' || !Object.hasOwn(row.fields, v)) return stop('Unresolved data field');
        const ty = row.fields[v];
        if (e.op === 'tableValues' && !eqScalar(ty)) stop('Unsupported table key equality');
        const field = `${this.type(row)}.field${Object.keys(row.fields).sort().indexOf(v)}`;
        return term(e.op, e.op === 'field' ? ty : e.op === 'project' ? seq(ty) : args[0].type, args, field);
      }
      case '==': case '===': case '!=': case '!==':
        arity(2); this.same(args[0].type, args[1].type);
        if (!eqScalar(args[0].type)) stop('Unsupported host equality');
        return term(e.op.startsWith('!') ? 'ne' : 'eq', bool, args);
      case 'not': case 'and': case 'or':
        arity(e.op === 'not' ? 1 : 2);
        args.forEach(a => this.same(a.type, bool));
        return term(e.op, bool, args);
      case '<': case '<=': case '>': case '>=':
        arity(2);
        args.forEach(a => this.same(a.type, integer));
        return term(e.op, bool, args);
      case 'int':
        arity(0);
        if (typeof v !== 'string' || !/^-?\d+$/.test(v)) return stop('Invalid integer literal');
        return term('int', integer, [], v);
      case 'str': {
        arity(0);
        if (typeof v !== 'string' || this.program.language !== 'typescript') return stop('Unsupported string literal');
        const units = Array.from({ length: v.length }, (_, i) => v.charCodeAt(i));
        return term('str', { kind: 'String' }, [], `([${units.join(', ')}] : List Nat)`);
      }
      case 'bool': arity(0); if (typeof v !== 'boolean') stop('Invalid Boolean literal'); return term('bool', bool, [], String(v));
      default: return stop(`Unsupported Lean operation ${e.op}`);
    }
  }
  model(goal: AssertionGoal): GoalModel {
    this.remaining = 25000;
    this.locations = [goal.loc];
    const env = this.bind(goal.binders, goal.loc);
    const requires: Term[] = [];
    for (const step of goal.prefix) {
      if (step.kind === 'unsupported') stop(step.reason);
      if (step.kind === 'let' || step.kind === 'snapshot') env.set(step.target, this.expr(step.expr, env));
      if (step.kind === 'require' || step.kind === 'ensure') {
        const req = this.expr(step.expr, env);
        this.same(req.type, bool);
        requires.push(req);
      }
    }
    const predicate = this.expr(goal.predicate, env);
    this.same(predicate.type, bool);
    const lhs = predicate.args[0];
    const formal = !requires.length && predicate.op === 'eq' && lhs.op === 'call' && lhs.args.length === goal.binders.length &&
      lhs.args.every((arg, i) => arg.op === 'param' && arg.value === `x${i}`);
    const symbols = new Set<string>();
    const seen = new Set<Term>();
    const visit = (term: Term) => {
      if (seen.has(term)) return;
      seen.add(term);
      this.spend();
      if (term.op === 'call' && !symbols.has(term.value!)) {
        symbols.add(term.value!);
        const def = this.defs.get(term.value!)!;
        this.locations.push(def.fn.loc);
        visit(def.body);
      }
      this.locations.push(term.loc);
      term.args.forEach(visit);
    };
    [predicate, ...requires].forEach(visit);
    return { goal, predicate, requires, summary: formal ? lhs.value : undefined, locations: this.locations, symbols: [...symbols] };
  }
  private params(binders: Fn['params']) { return binders.map(({type}, i) => `(x${i} : ${this.type(type)})`).join(' '); }
  /** Match one pointwise premise at the consumer's inputs. Only a goal or a positive
   * conjunct may request it. Quantifier binders are compared in their lexical scopes. */
  matchUnsafe(model: GoalModel, premise: UnsafePremise): number[] | undefined {
    const source = premise.model;
    const params = model.goal.binders;
    if (source.goal.binders.length !== params.length || source.goal.binders.some((p, i) => this.type(p.type) !== this.type(params[i].type))) return;
    let budget = 25000;
    const same = (a: Term, b: Term, bound: Map<Term, Term>): boolean => {
      if (--budget < 0 || a.op !== b.op || a.value !== b.value || a.args.length !== b.args.length || this.type(a.type) !== this.type(b.type)) return false;
      if (a.op === 'bound') return bound.get(a) === b;
      if (a.op === 'every' || a.op === 'some') {
        return same(a.args[0], b.args[0], bound) && same(a.args[2], b.args[2], new Map(bound).set(a.args[1], b.args[1]));
      }
      return a.args.every((arg, i) => same(arg, b.args[i], bound));
    };
    const requested = (term: Term): boolean => budget > 0 && (same(source.predicate, term, new Map()) ||
      (term.op === 'and' && term.args.some(requested)));
    if (!requested(model.predicate)) return;
    const guards = source.requires.map(guard => model.requires.findIndex(req => same(guard, req, new Map())));
    if (guards.every(i => i >= 0)) return guards;
  }
  generate(model: GoalModel, index: number, summaries: Summary[], bindings: UnsafeBinding[] = []): Generated {
    const declarations = new Map<string, string>();
    const applications: Application[] = [];
    const theorem = `vvClaim${index}`;
    let nodes = 0;
    let quantified = false;
    const boundNames = new Map<Term, string>();
    type Value = { text: string; prop?: string };
    const asProp = (x: Value) => x.prop ?? `(${x.text} = true)`;
    const pred = (prop: string): Value => ({ prop, text: `(decide ${prop})` });
    const emit = (t: Term, expand: boolean, at: string, vars?: Value[]): Value => {
      if (++nodes > 25000) return stop('Lean call expansion limit exceeded');
      if (t.op === 'every' || t.op === 'some') {
        quantified = true;
        const [rows, binder, body] = t.args;
        const list = emit(rows, expand, at, vars);
        const name = `row${boundNames.size}`;
        boundNames.set(binder, name);
        const predicate = emit(body, expand, at, vars);
        boundNames.delete(binder);
        const method = t.op === 'every' ? 'List.all' : 'List.any';
        return { text: `(${method} ${list.text} (fun ${name} => ${predicate.text}))` };
      }
      const args = t.args.map(x => emit(x, expand, at, vars));
      const [a, b, c] = args.map(x => x.text);
      switch (t.op) {
        case 'param': return vars?.[Number(t.value!.slice(1))] ?? { text: t.value! };
        case 'bound': return { text: boundNames.get(t) ?? stop('Predicate variable outside its binder') };
        case 'bool': case 'str': return { text: t.value! };
        case 'int': return { text: `(${t.value} : Int)` };
        case 'field': return { text: `(${t.value} ${a})` };
        case 'not': return { text: `(!${a})` };
        case 'and': return { text: `(${a} && ${b})` };
        case 'or': return { text: `(${a} || ${b})` };
        case '<': case '<=': case '>': case '>=': return pred(`(${a} ${t.op} ${b})`);
        case 'eq': return pred(`(${a} = ${b})`);
        case 'ne': return pred(`(${a} ≠ ${b})`);
        case 'sequence': return { text: `([${args.map(x => x.text).join(', ')}] : ${this.type(t.type)})` };
        case 'ite': return { text: `(if ${a} then ${b} else ${c})` };
        case 'length': return { text: `(Int.ofNat (List.length ${a}))` };
        case 'cardinality': return { text: `(Int.ofNat (vvCard ${a}))` };
        case 'nodup': return pred(`(List.Nodup ${a})`);
        case 'project': return { text: `(List.map ${t.value} ${a})` };
        case 'tableValues': return { text: `(vvTable ${t.value} ${a})` };
        case 'call': {
          const def = this.defs.get(t.value!)!;
          if (!declarations.has(def.name)) {
            const body = emit(def.body, false, '', undefined);
            declarations.set(def.name, `def ${def.name} ${this.params(def.fn.params)} : ${this.type(def.fn.returns)} := ${body.text}`);
          }
          const text = `(${[def.name, ...args.map(x => x.text)].join(' ')})`;
          if (!expand) return { text };
          // A theorem application under a predicate lambda is local to its binder.
          const summary = !boundNames.size && summaries.find(s => s.target === t.value);
          if (!summary) return emit(def.body, true, at, args);
          const use = { theorem: summary.theorem, claim: summary.id, index: summary.index, symbol: def.fn.symbol,
            arguments: args.map(x => x.text), loc: t.loc, at,
            substitution: def.fn.params.map((p, i) => ({ parameter: p.name, actual: args[i].text, type: p.type })),
          };
          if (!applications.some(prev => prev.at === at && prev.theorem === use.theorem && JSON.stringify(prev.arguments) === JSON.stringify(use.arguments))) applications.push(use);
          return { text };
        }
        default: return stop('Internal unsupported Lean value');
      }
    };
    const propositionAt = (term: Term, expand: boolean, at: string) => {
      const value = emit(term, expand, at);
      return ['eq', 'ne', 'nodup'].includes(term.op) ? asProp(value) : `(${value.text} = true)`;
    };
    const conditions = model.requires.map(req => propositionAt(req, false, ''));
    const premises = conditions.map((cond, i) => `(h${i} : ${cond})`);
    const proposition = propositionAt(model.predicate, false, '');
    const unsafeUses = bindings.map(({source, guards}): UnsafeUse => {
      const parameter = `u${source.index}`;
      const conclusion = propositionAt(source.model.predicate, false, '');
      const hypothesis = [...guards.map(i => conditions[i]), conclusion].join(' → ');
      premises.push(`(${parameter} : ${hypothesis})`);
      return { index: source.index, claim: source.claim, parameter, proposition: hypothesis, guards, loc: source.model.goal.loc };
    });
    const proof = unsafeUses.map(use => {
      const name = unsafeUses.length === 1 ? 'usedPremise' : `usedPremise${use.index}`;
      return `  have ${name} := ${[use.parameter, ...use.guards.map(i => `h${i}`)].join(' ')}`;
    });
    proof.push(...model.requires.map((req, i) => `  change ${propositionAt(req, true, `h${i}`)} at h${i}`));
    proof.push(`  change ${propositionAt(model.predicate, true, '')}`);
    for (const use of applications) proof.push(`  rw [${[use.theorem, ...use.arguments].join(' ')}]${use.at ? ` at ${use.at}` : ''}`);
    // Rewriting requires a match. A missing or stale call summary cannot manufacture a dependency edge.
    const summarized = [...new Set(applications.map(use => this.defs.get(use.symbol)!.name))];
    const unfold = [...declarations.keys()].filter(name => !summarized.includes(name));
    const simpRules = ['Int.ofNat_inj', ...unfold];
    if (quantified) simpRules.push('List.all_eq_not_any_not');
    proof.push(`  all_goals try simp_all [${simpRules.join(', ')}]`);
    proof.push('  all_goals split <;> simp_all');
    let reach = '';
    if (conditions.length) {
      const binders = this.params(model.goal.binders);
      const witness = model.goal.binders.map(() => 'default');
      reach = `theorem ${theorem}_reachable : ${binders ? `∃ ${binders}, ` : ''}${conditions.join(' ∧ ')} := by\n` +
        (witness.length ? `  refine ⟨${witness.join(', ')}, ?_⟩\n` : '') + '  decide\n\n';
    }
    const claim = `theorem ${theorem} ${[this.params(model.goal.binders), ...premises].join(' ')} : ${proposition} := by\n${proof.join('\n')}`;
    // At the consumer, the summarized implementation stays opaque; the equation is its interface.
    const statement = reach + (summarized.length
      ? `section\nattribute [local irreducible] ${summarized.join(' ')}\n${claim}\nend` : claim);
    return { statement, theorem, declarations: new Map([...this.records, ...declarations]), applications, unsafeUses };
  }
}
