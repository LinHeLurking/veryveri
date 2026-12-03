import { expandComparison } from '../ir-comparisons.js';
import { selectionBranches } from '../ir-selection.js';
import type { Expr, Fn, Loc, Stmt } from '../ir.js';
import { bindLambda, booleanValue, callbackMethods, containsCollection, hasConcreteDictionary, lambdaNames, projectionCoverage, readOnlyCallback, seqType } from './callbacks.js';
import { processOutcomes } from './process.js';
import { splitItem } from './split.js';
import { popSequence, rebindAfterPop, sequenceIdentity } from './pop.js';
import { concatenateFold, constructorFold, readOnlyFoldExpression, unfold } from './fold.js';
import { nativeInputLiterals } from './native.js';
import { applyCall, type CallCase, type CallServices } from './calls.js';
import {
  evalExpr,
  floating,
  readPath,
  writePath,
  truth,
  sameKey,
  indexCases,
  iterationValues,
  materialize,
  updateCollection,
  type Terms,
  type Value,
} from './values.js';

export type Fact = CallCase['facts'][number];
export interface Guard {
  expr: Expr;
  env: Map<string, Value>;
  term: string;
  entry: boolean;
}
export interface Path {
  env: Map<string, Value>;
  conditions: string[];
  environment?: Record<string, string>;
  facts: Fact[];
  guards: Guard[];
  decisions: Guard[];
  trace: Loc[];
  status: 'active' | 'return' | 'reject' | 'gap' | 'break' | 'continue';
  reason: string;
  gapTrace?: CallCase['gapTrace'];
  result?: Value;
  entry: boolean;
  snapshots: Map<string, string>;
  missing: { terms: string[]; provided: string }[];
}
interface Services extends CallServices {
  /** A native test may execute a resolved source body in its caller's symbolic frame. */
  sourceCall?: (expr: Expr, args: Value[], path: Path) => Promise<Step[]>;
  sourceGuard?: (path: Path, condition: string, guard: Expr) => Fact;
  terms: Terms;
  fn: Fn;
  asserts: boolean;
  maxStates: number;
  maxDepth: number;
  definition: (symbol: string) => Fn | undefined;
  pre: string[];
  division: (p: Path, expr: Expr, denominator: Value) => Promise<void>;
}
export const pathName = (e: Expr): string | undefined => {
  if (e.op === 'var') return String(e.value);
  const root = e.op === 'field' && e.args[0] ? pathName(e.args[0]) : undefined;
  return root === undefined ? undefined : root + '.' + e.value;
};
export function leaves(v: Value): string[] {
  const terms = new Set<string>();
  function visit(value: Value | undefined) {
    if (!value) return;
    if (value.term) terms.add(value.term);
    for (const field of Object.values(value.fields ?? {})) visit(field);
    for (const item of value.items ?? []) visit(item);
    for (const { key, value: entry } of value.entries ?? []) {
      visit(key);
      visit(entry);
    }
    for (const { condition, value: member } of value.alternatives ?? []) {
      terms.add(condition);
      visit(member);
    }
    // A caller can inspect these observations without ever reading an element.
    visit(value.sequenceLength);
    visit(value.integerLength);
    visit(value.setSize);
    visit(value.distinctCount?.());
  }
  visit(v);
  return [...terms];
}
function copy(p: Path): Path {
  return { ...p, env: new Map(p.env), snapshots: new Map(p.snapshots) };
}
function stopped(p: Path, reason: string): Path {
  return { ...p, status: 'gap', reason };
}
/** @contract
 * ensure result === '(not ' + term + ')'
 */
function opposite(term: string) {
  return `(not ${term})`;
}
function negate(expr: Expr): Expr {
  return { op: 'not', args: [expr], loc: expr.loc };
}
/**
 * @contract
 * ensure body.length !== 1 || result === (body[0]?.kind === 'raise')
 */
function rejects(body: Stmt[] = []): boolean {
  return (
    body.some((s) => s.kind !== 'pass') &&
    body.every((s, i) => s.kind === 'pass' || (i === body.length - 1 && s.kind === 'raise'))
  );
}
function handlesException(handler: string, raised: string, language: Fn['language']): boolean {
  if (handler === '*' || handler === raised) return true;
  if (language !== 'python' || raised === 'UnknownException') return false;
  if (handler === 'Exception' || handler === 'BaseException') return true;
  const parents: Record<string, string[]> = {
    UnicodeEncodeError: ['UnicodeError', 'ValueError'], UnicodeError: ['ValueError'],
    IndexError: ['LookupError'], KeyError: ['LookupError'],
    ZeroDivisionError: ['ArithmeticError'], OverflowError: ['ArithmeticError'],
  };
  return Object.hasOwn(parents, raised) && parents[raised].includes(handler);
}
const divisors = new Set(['//', '%', 'truncdiv', 'truncmod', '/']);
const effectful = (e: Expr): boolean =>
  e.op !== 'lambda' &&
  (e.op === 'call' || e.op === 'fold' || e.op === 'closure' || e.op === 'namedClosure' || e.op === 'invoke' ||
    e.op === 'callback' ||
    e.op === 'coalesce' ||
    e.op === 'defaultValue' ||
    e.op === 'callbackIf' ||
    e.op === 'unpackCallback' ||
    e.op === 'hashableItem' ||
    e.op === 'mappingItem' ||
    e.op === 'appendItems' || e.op === 'sortSequence' || e.op === 'popSequence' ||
    e.op === 'generatorYield' ||
    e.op === 'pyDictGet' ||
    e.op === 'pyDictAssign' ||
    (e.op === 'index') ||
    divisors.has(e.op) ||
    (e.op === 'method' && (callbackMethods.has(String(e.value)) || ['set', 'add', 'delete', 'get'].includes(String(e.value)))) ||
    e.args.some(effectful));
const unknown: Value = { deps: [], gap: 'no expression value' };
interface Step {
  p: Path;
  v: Value;
  returnedFromCall?: boolean;
}
export class Flow {
  private invocationDepth = 0;
  private readonly frame = Symbol('lexical frame');
  private splits = 0;
  constructor(
    private svc: Services,
    private stack: string[] = [svc.fn.symbol],
    private work = { calls: 0, callbackFrames: 0, feasible: new WeakMap<string[],boolean>() },
    private inspectPureBodies = false,
  ) {}
  async run(conditions: string[] = []): Promise<Path[]> {
    const p: Path = {
      env: new Map(this.svc.terms.initial),
      conditions,
      facts: [],
      guards: [],
      decisions: [],
      trace: [],
      status: 'active',
      reason: '',
      entry: true,
      snapshots: new Map(),
      missing: [],
    };
    const hints = nativeInputLiterals(this.svc.fn);
    const exact = copy(p);
    const matches: string[] = [];
    const tests: Expr[] = [];
    for (const [name,lit] of hints) {
      const entry=p.env.get(name);
      if (entry?.sort !== 'String' || !entry.term) continue;
      const concrete=evalExpr(lit,p.env,p.env,{language:this.svc.fn.language});
      if (!concrete.term || typeof concrete.constant !== 'string') continue;
      matches.push(`(= ${entry.term} ${concrete.term})`);
      const variable: Expr = {op:'var',args:[],value:name,loc:lit.loc};
      tests.push({op:'==',args:[variable,lit],loc:lit.loc});
      exact.env.set(name,{...entry,constant:concrete.constant});
    }
    let start = [p];
    if (matches.length) {
      const selected = '(and '+matches.join(' ')+')';
      const guard = tests.reduce((a,b) => ({op:'and',args:[a,b],loc:a.loc}));
      start = [this.branch(exact,selected,undefined,guard),this.branch(p,opposite(selected),undefined,negate(guard))];
    }
    const paths = await this.block(start, this.svc.fn.body);
    return paths.map((p) =>
      p.status === 'active'
        ? {
            ...p,
            status: 'return',
            result: { type: { kind: this.svc.fn.language === 'python' ? 'Null' : 'Undefined' }, deps: [] },
          }
        : p,
    );
  }
  private aliasGap(path: Path, target: string): string | undefined {
    // An independent SMT record per parameter cannot represent two arguments
    // pointing into the same writable object, including shared nested fields.
    if (!target.includes('.')) return;
    const owner=readPath(path.env,target.split('.').slice(0,-1).join('.'));
    if (owner.borrowedElement) return 'Mutation of an indexed caller-owned object needs a heap model';
    if (owner.recursiveInput) return 'Mutation of a recursive input record needs a heap alias model';
    function containsMutable(v: Value): boolean {
      return (
        !!v.fields &&
        ((v.type?.kind === 'Record' && v.type.mutable) || Object.values(v.fields).some(containsMutable))
      );
    }
    if ([...this.svc.terms.initial.values()].some((v) => v.items?.some(containsMutable)))
      return 'Possible alias between mutable sequence elements at ' + target;
    const mutable = [...this.svc.terms.initial].filter(([, v]) => containsMutable(v));
    if (mutable.length < 2) return;
    const receiver = readPath(path.env, target.split('.').slice(0, -1).join('.'));
    function contains(v: Value): boolean {
      return !!v.fields && (v.fields === receiver.fields || Object.values(v.fields).some(contains));
    }
    if (mutable.some(([key]) => contains(path.env.get(key)!)))
      return `possible alias between mutable inputs ${mutable.map(([k]) => k).join(', ')} at ${target}`;
  }
  private branch(p: Path, cond: string, guard?: Expr, decision?: Expr): Path {
    const q = copy(p);
    if (guard && this.svc.sourceGuard) q.facts = [...p.facts, this.svc.sourceGuard(p, cond, guard)];
    else q.conditions = [...p.conditions, cond];
    if (guard) q.guards = [...p.guards, { expr: guard, term: cond, env: new Map(p.env), entry: p.entry }];
    if (decision)
      q.decisions = [...p.decisions, { expr: decision, term: cond, env: new Map(p.env), entry: p.entry }];
    return q;
  }
  private evaluatePure(e: Expr, env: Map<string, Value>, pathConditions: readonly string[]) {
    const exits: { status: 'gap' | 'reject'; condition: string; reason: string; loc: Loc }[] = [];
    const record = (status: 'gap' | 'reject') => (reason: string, when: string[], loc: Loc) =>
      exits.push({ status, reason, condition: when.length ? '(and ' + when.join(' ') + ')' : 'true', loc });
    const value = evalExpr(e, env, this.svc.terms.initial, {
      language: this.svc.fn.language,
      pathConditions,
      moduleState: name => this.svc.terms.moduleState(name),
      onGap: record('gap'),
      onRaise: record('reject'),
    });
    return { exits, value };
  }
  private evaluationPaths(p: Path, result: ReturnType<Flow['evaluatePure']>): Step[] {
    const steps: Step[] = [];
    for (const { condition, reason, loc, status } of result.exits) {
      const blocked = { ...this.branch(p, condition), status, reason };
      steps.push({ p: { ...blocked, trace: [...blocked.trace, loc] }, v: unknown });
      if (condition === 'true') return steps;
      p = this.branch(p, opposite(condition));
    }
    steps.push({ p, v: result.value });
    return steps;
  }
  private truthOperands(steps: Step[]): Step[] {
    if (this.svc.fn.language !== 'python') return steps;
    return steps.flatMap((step): Step[] => {
      const {p,v} = step;
      if (p.status !== 'active') return [step];
      const blocked = truth(v,true).gap;
      if (!blocked) return [step];
      if (v.alternatives)
        return this.truthOperands(v.alternatives.map(choice => ({
          p:this.branch(p,choice.condition), v:choice.value,
        })));
      if (typeof v.pythonFunctionClass !== 'function') return [step];
      const ordinary = v.pythonFunctionClass().term!;
      // Python functions are always truthy. Other callable instances can
      // implement either truth protocol, mutate state or raise an exception.
      return [
        { p:this.branch(p,ordinary), v:{...v, pythonFunctionClass:'ordinary'} },
        { p:stopped(this.branch(p,opposite(ordinary)), blocked), v:unknown },
      ];
    });
  }
  private inIteration(defined: Value | undefined, current: Value | undefined): boolean {
    if (!defined) return true;
    for (let scope = current; scope; scope = scope.parentIteration)
      if (scope === defined) return true;
    return false;
  }
  private async callableIteration(e: Expr, p: Path): Promise<Step[]> {
    const python = this.svc.fn.language === 'python';
    // map(fn, iterable) reads the function first. array.map(fn) reads the array first.
    const firstIndex = python ? 1 : 0;
    const out: Step[] = [];
    for (const first of await this.expression(e.args[firstIndex], p)) {
      if (first.p.status !== 'active' || first.v.gap) { out.push(first); continue; }
      for (const second of await this.expression(e.args[1 - firstIndex], first.p)) {
        if (second.p.status !== 'active' || second.v.gap) { out.push(second); continue; }
        const callee = python ? first.v : second.v;
        if (!callee.closure) {
          out.push({ p: stopped(second.p, 'Iteration needs a known callable'), v: unknown });
          continue;
        }
        const prefix = '#iteratorCall' + this.work.callbackFrames++;
        const seq = prefix + '_seq', fn = prefix + '_fn';
        const frame = copy(second.p);
        frame.env.set(seq, python ? second.v : first.v);
        frame.env.set(fn, callee);
        const ref = (value: string): Expr => ({ op: 'var', loc: e.loc, value, args: [] });
        const names = (python ? ['item'] : ['item', 'index', 'array']).map(n => prefix + '_' + n);
        const invocation: Expr = { op: 'invoke', args: [ref(fn), ...names.map(ref)], loc: e.loc };
        const callback: Expr = { op: 'lambda', argNames: names, args: [invocation], loc: e.loc };
        for (const step of await this.arrayCallback({ ...e, args: [ref(seq), callback, ...e.args.slice(2)] }, frame)) {
          step.p.env.delete(fn);
          step.p.env.delete(seq);
          out.push(step);
        }
      }
    }
    return out;
  }
  private async fold(e: Expr, p: Path): Promise<Step[]> {
    const [source, callback, initial] = e.args;
    const python = this.svc.fn.language === 'python';
    if (callback.op !== 'lambda' || !readOnlyFoldExpression(callback.args[0]))
      return [{ p: stopped(p, 'Fold needs a read-only inline callback'), v: unknown }];
    const names = lambdaNames(callback);
    if (python ? names.length !== 2 : names.length > 3)
      return [{ p: stopped(p, 'Fold callback signature needs modeled argument binding'), v: unknown }];
    const frame = '#fold' + this.work.callbackFrames++ + '_';
    const slots = names.map((_, i) => frame + i);
    const body = bindLambda(callback.args[0], new Map(names.map((name, i) => [name, slots[i]])));
    const run = async (items: Value[], initialState: Step): Promise<Step[]> => {
      let states = [initialState],
        applications = 0;
      for (const [i, item] of items.entries()) {
        if (item.hole && !python) continue;
        const next: Step[] = [];
        for (const state of states) {
          if (state.p.status !== 'active' || state.v.gap) {
            next.push(state);
            continue;
          }
          if (++applications > this.svc.maxStates)
            return [{ p: stopped(initialState.p, 'Fold evaluation budget exhausted'), v: unknown }];
          const invocation = copy(state.p);
          const args = [state.v, item, floating(i)];
          slots.forEach((slot, j) => invocation.env.set(slot, args[j]));
          for (const result of await this.expression(body, invocation)) {
            slots.forEach((slot) => result.p.env.delete(slot));
            next.push(result);
          }
        }
        states = next;
      }
      return states;
    };
    const exits: Step[] = [];
    for (const seq of await this.expression(source, p)) {
      if (seq.p.status !== 'active' || seq.v.gap) {
        exits.push(seq);
        continue;
      }
      for (const init of await this.expression(initial, seq.p)) {
        if (init.p.status !== 'active' || init.v.gap) {
          exits.push(init);
          continue;
        }
        const inputs: { p: Path; items: Value[] }[] = [];
        if (seq.v.items && seq.v.plain) inputs.push({ p: init.p, items: seq.v.items });
        else if (seq.v.splitSource) {
          const text=concatenateFold(seq.v,init.v,callback.args[0],names);
          if (text) {exits.push({p:init.p,v:text});continue;}
          const fold = constructorFold(
            this.svc.fn,
            seq.v,
            initial,
            init.v,
            callback.args[0],
            names,
            init.p.env,
            (expr, env) => evalExpr(expr, env, env, { language: this.svc.fn.language }),
          );
          if (fold) {
            for (const part of unfold(fold))
              exits.push({ p: this.branch(init.p, part.condition), v: part.value });
            continue;
          }
          const limit = Math.min(4, this.svc.maxDepth, this.svc.maxStates);
          const n = seq.v.sequenceLength!.term!;
          const prefix: Value[] = [];
          for (let i = 0; i <= limit; i++) {
            inputs.push({ p: this.branch(init.p, `(= ${n} ${i})`), items: [...prefix] });
            prefix.push(splitItem(seq.v, String(i)));
          }
          exits.push({
            p: stopped(
              this.branch(init.p, `(> ${n} ${limit})`),
              'Fold over a longer sequence needs an inductive accumulator model',
            ),
            v: unknown,
          });
        } else {
          exits.push({
            p: stopped(init.p, 'Fold needs a locally constructed sequence with modeled elements'),
            v: unknown,
          });
          continue;
        }
        for (const input of inputs) exits.push(...(await run(input.items, { p: input.p, v: init.v })));
      }
    }
    return exits;
  }
  private async arrayCallback(e: Expr, p: Path): Promise<Step[]> {
    const [receiver, callback] = e.args;
    const method = String(e.value);
    const collects = ['map', 'flatMap', 'filter'].includes(method);
    const visitsHoles = method === 'find' || method === 'findIndex';
    const python = this.svc.fn.language === 'python';
    const prefix = '#cb' + this.work.callbackFrames++;
    const source = prefix + '_source',
      result = prefix + '_result';
    const params = [prefix + '_item', prefix + '_index', source];
    const slots = new Map(lambdaNames(callback).map((name, i) => [name, params[i]]));
    const target = callback.op === 'callback' ? this.svc.definition(String(callback.value)) : undefined;
    const unsupported =
      callback.op === 'callback' &&
      (!target || target.async || (python ? target.params.length !== 1 : target.params.length > 3));
    const body: Expr = unsupported
      ? {
          op: 'unsupported',
          value: 'Unsupported callback signature for ' + method,
          loc: callback.loc,
          args: [],
        }
      : target
        ? {
            op: 'call',
            value: target.symbol,
            loc: callback.loc,
            args: params
              .slice(0, target.params.length)
              .map((value) => ({ op: 'var', value, args: [], loc: callback.loc })),
          }
        : bindLambda(callback.args[0], slots);
    const out: Step[] = [];
    for (const received of await this.expression(receiver, p)) {
      const {p:path,v:receiverValue} = received;
      // Preserve live dictionary views in the frame: a mutation through an alias invalidates iteration.
      const base = python && !receiverValue.gap && (receiverValue.entries || receiverValue.iterableItems)
        ? {...materialize(receiverValue,true),viewOf:receiverValue.viewOf ?? receiverValue} : receiverValue;
      if (base.gap && !receiverValue.gap) {out.push({p:stopped(path,base.gap),v:unknown});continue;}
      if (path.status !== 'active' || base.gap) {
        out.push(received);
        continue;
      }
      const empty: Value = collects
        ? { type: seqType(e, this.svc.fn.language), items: [], plain:true, deps: base.deps }
        : method === 'every' || method === 'some'
          ? booleanValue(method === 'every', base.deps)
          : method === 'firstMatch' && e.args[2]
            ? evalExpr(e.args[2], path.env, this.svc.terms.initial, { language: this.svc.fn.language })
            : method === 'findIndex'
              ? floating(-1)
              : { type: { kind: python ? 'Null' : 'Undefined' }, deps: base.deps };
      const exhausted = (q: Path): Step =>
        method === 'firstMatch' && !e.args[2]
          ? { p: { ...q, status: 'reject', reason: 'StopIteration' }, v: unknown }
          : { p: q, v: q.env.get(result) ?? empty };
      if (!base.items) {
        const length = base.sequenceLength;
        if (!length?.term || base.type?.kind !== 'Seq' || (python && !base.type.pythonList)) {
          out.push({ p: stopped(path, method + ' requires a modeled sequence'), v: unknown });
          continue;
        }
        const projection = body.op === 'generatorYield' ? body.args[0] : body;
        let projectionTrace: Path['gapTrace'];
        let concreteReadOnly = false;
        if (base.type.items.length === 1) {
          const local = new Map(path.env);
          local.set(params[0], this.svc.terms.fresh(base.type.items[0], 'map_element'));
          local.set(params[1], this.svc.terms.fresh({ kind: python ? 'Int' : 'Float64' }, 'map_index'));
          local.set(source, base);
          const coverage = projectionCoverage(
            projection,
            local,
            this.svc.terms.initial,
            this.svc.fn.symbol,
            this.svc.fn.language,
            this.svc.resolve,
          );
          projectionTrace = coverage.trace;
          concreteReadOnly = coverage.readOnly;
          let mapped: Value | undefined;
          if (!projectionTrace.length) {
            if (!coverage.calls) mapped = evalExpr(projection, local, this.svc.terms.initial, { language: this.svc.fn.language });
            else {
              // applyCall checks each actual parameter type at this arbitrary element. Retain the type only
              // when the entire trial has one returning exit, without an exception or coverage gap.
              const trial = await this.expression(projection, { ...copy(path), env: local });
              if (trial.length === 1 && trial[0].p.status === 'active' && !trial[0].v.gap)
                mapped = trial[0].v;
              else
                for (const step of trial) {
                  if (step.p.status !== 'active' || step.v.gap)
                    projectionTrace.push({
                      symbol: this.svc.fn.symbol,
                      loc: projection.loc,
                      reason: step.p.reason || step.v.gap || 'Multiple callback exits',
                    });
                }
            }
          }
          if (
            mapped &&
            !mapped.gap &&
            (mapped.sort ||
              mapped.plain ||
              (mapped.entries && python) ||
              ['Null', 'Undefined'].includes(mapped.type?.kind ?? ''))
          ) {
            const deps = [...new Set([...base.deps, ...mapped.deps, ...coverage.claims])];
            if (method === 'map') {
              out.push({
                p: path,
                v: {
                  type: { kind: 'Seq', items: [mapped.type ?? { kind: 'Unknown' }], pythonList: python },
                  sequenceLength: { ...length, deps },
                  deps,
                },
              });
              continue;
            }
            const decision = truth(mapped, python).term;
            if (
              method === 'forEach' ||
              (method === 'flatMap' && mapped.items?.length === 0) ||
              (method === 'every' && decision === 'true') ||
              (['some', 'filter', 'find', 'findIndex'].includes(method) && decision === 'false')
            ) {
              out.push({ p: path, v: { ...empty, deps } });
              continue;
            }
            // Python list iteration visits each index.
            if (
              (python && method === 'some' && decision === 'true') ||
              (python && method === 'every' && decision === 'false')
            ) {
              out.push({
                p: path,
                v: {
                  type: { kind: 'Bool' },
                  sort: 'Bool',
                  term: `(${method === 'some' ? 'distinct' : '='} ${length.term} 0)`,
                  deps,
                },
              });
              continue;
            }
          }
        }
        const zero = `(= ${length.term} 0)`;
        let residual = opposite(zero);
        const lookup = base.sequenceLookup;
        const readsCallbackArray = (expr:Expr):boolean =>
          expr.op==='var' && expr.value===source || expr.args.some(readsCallbackArray);
        if (concreteReadOnly && base.singleRecord && lookup && callback.op === 'lambda' && !readsCallbackArray(body) &&
            (method === 'some' || method === 'every')) {
          const ordinary = lookup.ordinary().term!;
          out.push({p: stopped(this.branch(path, opposite(ordinary)),
            'Sequence quantification may invoke a custom iterator or array method'), v:unknown});
          out.push(exhausted(this.branch(path, `(and ${ordinary} ${zero})`)));
          // The real slot values are shared by successive some/every calls on this receiver,
          // including indexed observations performed by the caller. A dynamic indexed slot may
          // alias the second entry, so retain that case until indices can be reconciled.
          const limit = lookup.slots.some(slot => !/^\d+$/.test(slot.position)) ? 1 : 2;
          for (let count = 1; count <= limit; count++) {
            const exact = this.branch(path, `(and ${ordinary} (= ${length.term} ${count}))`);
            if (!await this.feasibleWithoutGuarantees(exact,e.loc)) continue;
            const slots = Array.from({length:count}, (_,i) => lookup.slot(String(i)));
            const input = prefix + '_quantified';
            exact.env.set(input, {...base, items: slots.map(s => ({...s.value, plain:!python})),
              callbackElements:slots.map(s=>({present:s.present,ordinary:s.record}))});
            const variable:Expr = {op:'var',args:[],value:input,loc:receiver.loc};
            for (const step of await this.arrayCallback({...e,args:[variable,callback]},exact)) {
              step.p.env.delete(input);
              out.push(step);
            }
          }
          const gap = stopped(this.branch(path,`(and ${ordinary} (> ${length.term} ${limit}))`),
            method + ' on a longer record sequence needs a quantified predicate summary');
          gap.trace=[...path.trace, callback.loc];
          out.push({p:gap,v:unknown});
          continue;
        }
        if (
          concreteReadOnly &&
          base.singleRecord &&
          method === 'map' &&
          callback.op === 'lambda' &&
          projectionTrace?.length
        ) {
          // Refine an actual one-element input. Its fields and possible hole are attached to the
          // original input model so a counterexample can replay the same array.
          const first = base.singleRecord();
          const one = `(= ${length.term} 1)`;
          const present = first.present?.term ?? 'true';
          const ordinary = first.ordinary.term!;
          const ordinarySequence = base.sequenceLookup!.ordinary().term!;
          const scalar = copy(this.branch(path, `(and ${one} ${ordinarySequence} ${present} ${ordinary})`));
          if (
            (await this.svc.query([...scalar.conditions, ...scalar.facts.map((f) => f.term)], e.loc, false))
              .status !== 'unsat'
          ) {
            const input = prefix + '_singleton';
            scalar.env.set(input, {
              ...base,
              items: [{ ...first.value, plain: !python }],
              singleRecord: undefined,
            });
            const variable: Expr = { op: 'var', value: input, args: [], loc: receiver.loc };
            const checked = new Flow(this.svc, this.stack, this.work, true);
            for (const step of await checked.arrayCallback({ ...e, args: [variable, callback] }, scalar)) {
              step.p.env.delete(input);
              out.push(step);
            }
          }
          if (first.present)
            out.push({
              p: this.branch(path,  `(and ${one} ${ordinarySequence} (not ${present}))`),
              v: { ...empty, items: [{ type: { kind: 'Undefined' }, hole: true, deps: base.deps }] },
            });
          const exotic = stopped(
            this.branch(path, `(and ${one} ${ordinarySequence} ${present} (not ${ordinary}))`),
            'Nonempty callback input may use getters, proxy traps or a custom record layout',
          );
          exotic.trace = [...path.trace, callback.loc];
          out.push({ p: exotic, v: unknown });
          const custom = stopped(this.branch(path,`(and ${one} (not ${ordinarySequence}))`),
            'Singleton iteration may invoke custom sequence access');
          custom.trace = [...path.trace, callback.loc];
          out.push({p:custom,v:unknown});
          residual = `(> ${length.term} 1)`;
        }
        const blocked = stopped(
          this.branch(path, residual),
          method + ' callback on a nonempty sequence needs element values or a total summary',
        );
        blocked.trace = [...path.trace, callback.loc];
        blocked.gapTrace = projectionTrace;
        out.push(exhausted(this.branch(path, zero)), { p: blocked, v: unknown });
        continue;
      }
      const first = copy(path);
      first.env.set(source, base);
      first.env.set(prefix+'_iteration',{viewOf:base,deps:[]});
      first.env.set(result, empty);
      let active: Path[] = [first];
      const finished: Step[] = [];
      for (let i = 0; i < base.items.length && active.length; i++) {
        const next: Path[] = [];
        for (let frame of active) {
          const observed = base.callbackElements?.[i];
          if (observed?.present) {
            // some and every skip missing array properties, including in the middle of a sequence.
            next.push(this.branch(frame, opposite(observed.present.term!)));
            frame = this.branch(frame, observed.present.term!);
          }
          if (observed?.ordinary) {
            const custom = stopped(this.branch(frame, opposite(observed.ordinary.term!)),
              'Visited record predicate may invoke a getter, proxy trap or a custom record layout');
            custom.trace = [...frame.trace, callback.loc];
            finished.push({p:custom,v:unknown});
            frame = this.branch(frame, observed.ordinary.term!);
          }
          const current = frame.env.get(source)!.items![i];
          const accumulated = frame.env.get(result)!;
          if (current.hole && !visitsHoles) {
            if (method === 'map')
              frame.env.set(result, { ...accumulated, items: [...accumulated.items!, current] });
            next.push(frame);
            continue;
          }
          frame.env.set(params[0], current.hole ? { ...current, hole: false } : current);
          frame.env.set(
            params[1],
            python ? { sort: 'Int', type: { kind: 'Int' }, term: String(i), deps: [] } : floating(i),
          );
          const previousIteration = frame.env.get('#iterationFrame');
          frame.env.set('#iterationFrame', { deps: [], parentIteration: previousIteration });
          for (const step of await this.expression(body, frame, !!target)) {
            if (previousIteration) step.p.env.set('#iterationFrame', previousIteration);
            else step.p.env.delete('#iterationFrame');
            const q = step.p,
              v = step.v;
            if (
              python &&
              callback.op === 'callback' &&
              q.status === 'reject' &&
              q.reason === 'StopIteration'
            ) {
              finished.push(exhausted({ ...q, status: 'active', reason: '' }));
              continue;
            }
            if (q.status !== 'active' || v.gap) {
              finished.push({ p: q.status === 'active' ? stopped(q, v.gap!) : q, v: unknown });
              continue;
            }
            const acc = q.env.get(result)!;
            const append = (r: Path, items: Value[]) => {
              r.env.set(result, {
                ...acc,
                items: [...acc.items!, ...items],
                deps: [...new Set([...acc.deps, ...v.deps])],
              });
              next.push(r);
            };
            if (method === 'map') {
              append(q, [v]);
              continue;
            }
            if (method === 'flatMap') {
              if (v.items)
                append(
                  q,
                  v.items.filter((item) => !item.hole),
                );
              else if (
                !python &&
                (v.sort ||
                  ['Null', 'Undefined', 'Map', 'Set'].includes(v.type?.kind ?? '') ||
                  (v.plain && v.fields))
              )
                append(q, [v]);
              else
                finished.push({ p: stopped(q, 'flatMap needs a modeled callback result shape'), v: unknown });
              continue;
            }
            if (method === 'forEach') {
              next.push(q);
              continue;
            }
            if (method === 'firstMatch') {
              if (!v.items || v.items.length > 1)
                finished.push({ p: stopped(q, 'Generator step requires a modeled yield'), v: unknown });
              else if (v.items.length) finished.push({ p: q, v: v.items[0] });
              else next.push(q);
              continue;
            }
            const decision = truth(v, python);
            if (!decision.term || decision.gap) {
              finished.push({
                p: stopped(q, decision.gap ?? 'Unsupported callback truth value'),
                v: unknown,
              });
              continue;
            }
            for (const flag of [true, false]) {
              if (decision.term === String(!flag)) continue;
              const r =
                decision.term === String(flag)
                  ? q
                  : this.branch(q, flag ? decision.term : opposite(decision.term));
              if (method === 'filter') {
                if (flag) append(r, [r.env.get(params[0])!]);
                else next.push(r);
              } else if ((method === 'some' && flag) || (method === 'every' && !flag))
                finished.push({ p: r, v: booleanValue(flag, v.deps) });
              else if (method === 'find' && flag) finished.push({ p: r, v: r.env.get(params[0])! });
              else if (method === 'findIndex' && flag) finished.push({ p: r, v: floating(i) });
              else next.push(r);
            }
          }
        }
        const limit=Math.min(this.svc.maxStates,256);
        if (next.length+finished.length>limit) {
          for (let j=next.length-1;j>=0;j--)
            if (!await this.feasibleWithoutGuarantees(next[j],e.loc)) next.splice(j,1);
          for (let j=finished.length-1;j>=0;j--)
            if (!await this.feasibleWithoutGuarantees(finished[j].p,e.loc)) finished.splice(j,1);
        }
        if (next.length + finished.length > limit) {
          finished.splice(0, finished.length, {
            p: stopped(path, 'Callback path budget exhausted'),
            v: unknown,
          });
          active = [];
          break;
        }
        active = next;
      }
      finished.push(...active.map(exhausted));
      for (const step of finished) {
        const q = copy(step.p);
        for (const slot of [...params, result,prefix+'_iteration']) q.env.delete(slot);
        out.push({ p: q, v: step.v });
      }
    }
    return out;
  }
  private compactLookup(options:NonNullable<ReturnType<typeof indexCases>>) {
    const success=options.filter(o=>!o.value.gap && !o.error);
    if (success.length<2) return options;
    // Membership and value alternatives are correlated with the requested key. A getter,
    // custom mapping or exceptional read remains a distinct exit.
    const merged={condition:'(or '+success.map(o=>o.condition).join(' ')+')',value:{
      alternatives:success.map(({condition,value})=>({condition,value})),deps:[...new Set(success.flatMap(o=>o.value.deps))]}};
    return [merged,...options.filter(o=>o.value.gap || o.error)];
  }
  private async expression(e: Expr, p: Path, inlineCallback = false, compactRead = false): Promise<Step[]> {
    const old = this.svc.terms.initial;
    if (e.op === 'compareChain') return this.expression(expandComparison(e), p, inlineCallback, compactRead);
    if (e.op === 'bindValue') {
      const [source, body] = e.args;
      const key = String(e.value);
      const out: Step[] = [];
      for (const step of await this.expression(source, p)) {
        if (step.p.status !== 'active' || step.v.gap) { out.push(step); continue; }
        const frame = copy(step.p);
        const previous = frame.env.get(key);
        frame.env.set(key, step.v);
        for (const result of await this.expression(body, frame, inlineCallback, compactRead)) {
          const exit = copy(result.p);
          if (previous) exit.env.set(key, previous);
          else exit.env.delete(key);
          out.push({ ...result, p:exit });
        }
      }
      return out;
    }
    if (e.op === 'errorMessage' || e.op === 'discard') {
      const source = e.args[0];
      // Handlers observe the exception class. Evaluate the arguments and all coercions
      // in source order, including an earlier argument's exception or user-defined conversion.
      if (source.op === 'template' || source.op === 'toString' || e.op === 'errorMessage') {
        const parts = source.op === 'template' || source.op === 'toString' ? source.args : [source];
        let steps: Step[] = [{ p, v: { type: { kind: 'Undefined' }, deps: [] } }];
        for (const part of parts) {
          const next: Step[] = [];
          const conversion: Expr = { op: 'checkTextConversion', args: [part], loc: part.loc,
            value: source.op === 'toString' ? 'explicit' : 'implicit' };
          for (const step of steps) {
            if (step.p.status !== 'active' || step.v.gap) next.push(step);
            else next.push(...await this.expression(conversion, step.p));
          }
          steps = next;
        }
        return steps;
      }
      return this.expression(source, p);
    }
    if (e.op === 'closure' || e.op === 'namedClosure') {
      let expression = e;
      if (e.op === 'namedClosure') {
        const target = this.svc.fn.nested?.find(local => local.symbol === e.value);
        if (!target) return [{ p: stopped(p, 'Unresolved local function ' + e.value), v: unknown }];
        const names = target.params.map(param => param.name);
        expression = {
          op: 'closure', argNames: names, loc: e.loc,
          args: [{ op: 'call', value: target.symbol, args: names.map(value => ({op:'var', value, args:[], loc:e.loc})), loc:e.loc }],
        };
      }
      const closure = { expression, frame: this.frame, iteration: p.env.get('#iterationFrame') };
      return [{ p, v: { type: { kind: 'RuntimeTag', tag: 'function' }, closure, deps: [] } }];
    }
    if (e.op === 'generatorYield') {
      const steps = await this.expression(e.args[0], p);
      return steps.map((step) =>
        step.p.status === 'reject' && step.p.reason === 'StopIteration'
          ? { ...step, p: { ...step.p, reason: 'RuntimeError' } }
          : step,
      );
    }
    if (['mappingItem', 'hashableItem', 'unpackCallback'].includes(e.op)) {
      const out: Step[] = [];
      for (const step of await this.expression(e.args[0], p)) {
        const { p: q, v } = step;
        if (q.status !== 'active' || v.gap) {
          out.push(step);
          continue;
        }
        if (e.op === 'mappingItem') {
          if (v.items && v.items.length !== 2)
            out.push({ p: { ...q, status: 'reject', reason: 'ValueError' }, v: unknown });
          else if (v.items && typeof v.items[0].constant === 'string') out.push(step);
          else
            out.push({
              p: stopped(q, 'Generator dictionary entry needs a modeled pair and key'),
              v: unknown,
            });
          continue;
        }
        if (e.op === 'hashableItem') {
          if (v.sort && ['Bool', 'String', 'Int'].includes(v.sort)) out.push(step);
          else if (
            v.type?.kind === 'Map' ||
            v.type?.kind === 'Set' ||
            (v.type?.kind === 'Seq' && v.type.pythonList)
          )
            out.push({ p: { ...q, status: 'reject', reason: 'TypeError' }, v: unknown });
          else
            out.push({ p: stopped(q, 'Generator set element needs a modeled hash operation'), v: unknown });
          continue;
        }
        const names = lambdaNames(e.args[1]);
        const python = this.svc.fn.language === 'python';
        if (!v.items) {
          out.push({ p: stopped(q, 'Callback destructuring needs a modeled element sequence'), v: unknown });
          continue;
        }
        if (python && names.length !== v.items.length) {
          out.push({ p: { ...q, status: 'reject', reason: 'ValueError' }, v: unknown });
          continue;
        }
        const frame = copy(q);
        const prefix = '#unpack' + this.work.callbackFrames++ + '_';
        const slots = new Map(names.map((name, i) => [name, prefix + i]));
        names.forEach((name, i) =>
          frame.env.set(slots.get(name)!, v.items![i] ?? { type: { kind: 'Undefined' }, deps: v.deps }),
        );
        const body = bindLambda(e.args[1].args[0], slots);
        for (const bound of await this.expression(body, frame)) {
          for (const slot of slots.values()) bound.p.env.delete(slot);
          out.push(bound);
        }
      }
      return out;
    }
    if (e.op === 'fold') return this.fold(e,p);
    if (e.op === 'index') {
      const out: Step[] = [];
      for (const receiver of await this.expression(e.args[0], p)) {
        if (receiver.p.status !== 'active' || receiver.v.gap) {
          out.push(receiver);
          continue;
        }
        for (const index of await this.expression(e.args[1], receiver.p)) {
          if (index.p.status !== 'active' || index.v.gap) {
            out.push(index);
            continue;
          }
          let options = indexCases(receiver.v, index.v, e.value === 'python');
          if (!options) {
            out.push({ p: index.p, v: { deps: [], gap: 'Unsupported sequence or index type' } });
            continue;
          }
          if (options.length > Math.min(this.svc.maxStates, 257)) {
            out.push({ p: stopped(index.p, 'Sequence index path budget exhausted'), v: unknown });
            continue;
          }
          if (compactRead && receiver.v.stringLookup) options=this.compactLookup(options);
          const seen = receiver.v.sequenceLookup && options.find(o=>index.p.conditions.includes(o.condition));
          for (const option of seen ? [seen] : options) {
            const path = seen || option.condition==='true' ? index.p : this.branch(index.p, option.condition);
            if (option.value.gap && !option.error) {
              out.push({p:stopped(path,option.value.gap),v:option.value});
              continue;
            }
            out.push({
              p: option.error ? { ...path, status: 'reject', reason: option.error } : path,
              v: option.value,
            });
          }
        }
      }
      return out;
    }
    if (e.op === 'method' && callbackMethods.has(String(e.value)) &&
        (e.args.length === 2 || e.value === 'firstMatch' && e.args.length === 3)) {
      if (['lambda', 'callback'].includes(e.args[1].op)) return this.arrayCallback(e, p);
      if (['var', 'closure'].includes(e.args[1].op)) return this.callableIteration(e, p);
    }
    if (e.op === 'coalesce' || e.op === 'defaultValue') {
      const absent = e.op === 'defaultValue' ? ['Undefined'] : ['Undefined','Null'];
      const out: Step[] = [];
      for (const left of await this.expression(e.args[0], p)) {
        if (left.p.status === 'active' && left.v.alternatives) {
          for (const choice of left.v.alternatives) {
            const path = this.branch(left.p, choice.condition);
            if (absent.includes(choice.value.type?.kind ?? ''))
              out.push(...(await this.expression(e.args[1], path)));
            else out.push({ p: path, v: choice.value });
          }
          continue;
        }
        if (left.v.type?.kind === 'NonNumber') {
          out.push({ p: stopped(left.p, 'Nullish operand needs runtime narrowing'), v: unknown });
          continue;
        }
        if (
          left.p.status === 'active' &&
          !left.v.gap &&
          absent.includes(left.v.type?.kind ?? '')
        )
          out.push(...(await this.expression(e.args[1], left.p)));
        else out.push(left);
      }
      return out;
    }
    if (!effectful(e)) {
      const evaluated = this.evaluatePure(e, p.env, p.conditions);
      const conditional = ['and', 'or', 'ite'].includes(e.op);
      // Scalars share an SMT expression. Split a conditional with compound or
      // unsupported branches so each successor can inspect its selected operand.
      if (!conditional || (!evaluated.value.gap && !evaluated.value.alternatives))
        return this.evaluationPaths(p, evaluated);
    }
    if (['and', 'or', 'ite', 'callbackIf'].includes(e.op) && e.args.length >= 2) {
      const out: Step[] = [];
      for (const { p: q, v: raw } of this.truthOperands(await this.expression(e.args[0], p))) {
        const v = truth(raw, this.svc.fn.language === 'python');
        if (q.status !== 'active' || v.sort !== 'Bool' || !v.term) {
          out.push({
            p: q.status === 'active' ? stopped(q, v.gap ?? 'unsupported conditional truth value') : q,
            v,
          });
          continue;
        }
        for (const flag of [true, false]) {
          if ((v.term === 'true' && !flag) || (v.term === 'false' && flag)) continue;
          const r = this.branch(q, flag ? v.term : opposite(v.term));
          if (e.op === 'ite' || e.op === 'callbackIf') out.push(...(await this.expression(e.args[flag ? 1 : 2], r)));
          else if (flag === (e.op === 'and')) {
            const tail = e.args.slice(1);
            out.push(...(await this.expression(tail.length === 1 ? tail[0] : { ...e, args: tail }, r)));
          } else
            out.push({
              p: r,
              v:
                raw.sort === 'Bool'
                  ? { type: { kind: 'Bool' }, term: String(flag), sort: 'Bool', deps: raw.deps }
                  : raw,
            });
        }
      }
      return out;
    }
    let states: { p: Path; args: Value[] }[] = [{ p, args: [] }];
    const mappingMethod = e.op === 'pyDictGet' || e.op === 'method' && ['get','has'].includes(String(e.value));
    for (const [index,arg] of e.args.entries()) {
      const next: typeof states = [];
      for (const state of states) {
        if (state.p.status !== 'active') {
          next.push(state);
          continue;
        }
        if (arg.op === 'lambda') {
          next.push({ p: state.p, args: [...state.args, unknown] });
          continue;
        }
        let p = state.p;
        // Method lookup precedes argument evaluation. An overridden getter can
        // run even when evaluating the key itself throws.
        if (e.op==='popSequence' && index===1 && !state.args[0].plain) {
          next.push({p:stopped(state.p,'Popping a caller-owned or custom sequence needs a writable array and alias model'),args:state.args});
          continue;
        }
        if (mappingMethod && index === 1 && e.args.slice(1).some(effectful)) {
          const receiver = state.args[0];
          const cardinality = receiver.mapCardinality ?? (e.op === 'pyDictGet' ? receiver.ownKeyCount : undefined);
          if (cardinality) {
            const ordinary = cardinality().ordinary.term!;
            const reason = receiver.mapCardinality ? 'Map lookup may invoke a custom method or proxy trap' :
              'Dictionary lookup may invoke a getter, proxy trap or custom mapping protocol';
            next.push({p:stopped(this.branch(p,opposite(ordinary)),reason), args:state.args});
            p = this.branch(p,ordinary);
          }
        }
        for (const step of await this.expression(['fieldInit', 'spread', 'dictSpread', 'recordSpread'].includes(arg.op) ? arg.args[0] : arg, p))
          next.push({
            p: step.v.gap && step.p.status === 'active' ? stopped(step.p, step.v.gap) : step.p,
            args: [...state.args, step.v],
          });
      }
      states = next;
    }
    const out: Step[] = [];
    for (const { p: q, args } of states) {
      if (q.status !== 'active') {
        out.push({ p: q, v: unknown });
        continue;
      }
      if (e.op==='popSequence') {
        const [receiver,index]=args;
        const identity=sequenceIdentity(receiver);
        // Evaluating a positional argument may already have mutated the bound receiver.
        const current=identity && [...q.env.values()].find(v=>sequenceIdentity(v)===identity);
        if (index && effectful(e.args[1]) && !current) {
          out.push({p:stopped(q,'Indexed pop with an effectful argument needs a live receiver binding'),v:unknown});
          continue;
        }
        const base=current??receiver;
        for(const option of popSequence(base,index,this.svc.fn.language==='python',String(e.value??''),this.svc.maxStates)){
          const branch=option.condition==='true'?q:this.branch(q,option.condition);
          if(option.value.gap) out.push({p:stopped(branch,option.value.gap),v:option.value});
          else if(option.error) out.push({p:{...branch,status:'reject',reason:option.error},v:unknown});
          else if (option.updated) {
            const next=copy(branch), issue=rebindAfterPop(next.env,base,option.updated);
            if(option.reconstruction) next.conditions=[...next.conditions,option.reconstruction];
            out.push({p:issue?stopped(branch,issue):next,v:issue?unknown:option.value});
          } else out.push({p:branch,v:option.value});
        }
        continue;
      }
      if (e.op === 'appendItems' || e.op === 'sortSequence') {
        const [base, additions] = args;
        const python = this.svc.fn.language === 'python';
        const none: Value = { type: { kind: 'Null' }, deps: base.deps };
        if (!base.plain || !base.items || base.borrowedElement) {
          out.push({
            p: stopped(q, 'Sequence mutation needs an ordinary locally constructed array'),
            v: unknown,
          });
          continue;
        }
        if (e.op === 'sortSequence') {
          if (
            args.length > 1 &&
            (args.length !== 2 || (e.args[1].op !== 'lambda' && args[1].type?.kind !== 'Undefined'))
          )
            out.push({ p: stopped(q, 'Sort comparator needs a modeled callable'), v: unknown });
          else if (base.items.length <= 1) out.push({ p: q, v: python ? none : base });
          else out.push({ p: stopped(q, 'Sorting multiple elements needs modeled comparisons'), v: unknown });
          continue;
        }
        if (!additions.items) {
          out.push({ p: stopped(q, 'Append needs a finite sequence of arguments'), v: unknown });
          continue;
        }
        const items = base.items;
        const identity = base.arrayIdentity ?? items;
        const alias = (v: Value) => (v.arrayIdentity ?? v.items) === identity;
        const embedded = (v: Value): boolean =>
          (!!v.viewOf && alias(v.viewOf)) ||
          [
            ...Object.values(v.fields ?? {}),
            ...(v.items ?? []),
            ...(v.entries ?? []).map((entry) => entry.value),
          ].some((child) => alias(child) || embedded(child));
        if (
          additions.items.length &&
          ([...q.env.values()].some(embedded) || additions.items.some((v) => alias(v) || embedded(v)))
        ) {
          out.push({
            p: stopped(q, 'Array append through a nested reference or active iterator needs heap tracking'),
            v: unknown,
          });
          continue;
        }
        const updated = {
          ...base,
          items: [...items, ...additions.items],
          arrayIdentity: identity,
          sequenceLength: undefined,
          deps: [...new Set([...base.deps, ...additions.deps])],
        };
        const r = copy(q);
        if (additions.items.length) for (const [name, value] of r.env) if (alias(value)) r.env.set(name, updated);
        out.push({ p: r, v: python ? none : { ...floating(updated.items.length), deps: updated.deps } });
        continue;
      }
      if (e.op === 'pyDictGet' && args[0]?.stringLookup && args.length >= 2 && args.length <= 3) {
        const options = indexCases(args[0],args[1],true);
        if (!options) { out.push({p:stopped(q,'Dictionary.get needs a modeled string key'),v:unknown}); continue; }
        const fallback=args[2] ?? {type:{kind:'Null'} as const,deps:args[0].deps};
        const returns=options.map(option=>option.error==='KeyError' ? {condition:option.condition,value:fallback} : option);
        for (const option of compactRead?this.compactLookup(returns):returns)
          out.push({p:this.branch(q,option.condition),v:option.value});
        continue;
      }
      if (e.op === 'method' && e.value === 'get' && args.length === 2 && args[0].entries) {
        let pending: Path | undefined = q;
        for (const entry of [...args[0].entries].reverse()) {
          const match = sameKey(entry.key, args[1]);
          if (match.gap || !match.term) {
            out.push({ p: stopped(pending, match.gap ?? 'Unsupported map key'), v: unknown });
            pending = undefined;
            break;
          }
          if (match.term !== 'false')
            out.push({
              p: this.branch(pending, match.term),
              v: entry.deleted ? { type: { kind: 'Undefined' }, deps: [] } : entry.value,
            });
          if (match.term === 'true') {
            pending = undefined;
            break;
          }
          pending = this.branch(pending, opposite(match.term));
        }
        if (pending) out.push({ p: pending, v: { type: { kind: 'Undefined' }, deps: [] } });
        continue;
      }
      if (
        e.awaited &&
        [...this.svc.terms.initial.values()].some((v) => v.fields || v.items || v.entries || v.sequenceLength || v.mapCardinality || v.stringLookup)
      ) {
        out.push({ p: stopped(q, 'Shared objects may change while awaiting settlement'), v: unknown });
        continue;
      }
      if (e.op === 'invoke') {
        const [callee, ...actuals] = args;
        const closure = callee.closure;
        if (!closure || closure.frame !== this.frame ||
            !this.inIteration(closure.iteration, q.env.get('#iterationFrame'))) {
          out.push({ p: stopped(q, 'Callable needs its defining lexical frame'), v: unknown });
          continue;
        }
        const names = closure.expression.argNames ?? [];
        if (this.svc.fn.language === 'python' && actuals.length !== names.length) {
          out.push({ p: { ...q, status: 'reject', reason: 'TypeError' }, v: unknown });
          continue;
        }
        if (this.invocationDepth >= Math.min(16, this.svc.maxDepth) || ++this.work.calls > this.svc.maxStates) {
          out.push({ p: stopped(q, 'Local callable evaluation budget exhausted'), v: unknown });
          continue;
        }
        const frame = copy(q);
        const prefix = '#invoke' + this.work.callbackFrames++ + '_';
        const slots = new Map(names.map((name, i) => [name, prefix + i]));
        names.forEach((name, i) => frame.env.set(slots.get(name)!, actuals[i] ?? { type: { kind: 'Undefined' }, deps: [] }));
        this.invocationDepth++;
        try {
          for (const step of await this.expression(bindLambda(closure.expression.args[0], slots), frame)) {
            for (const slot of slots.values()) step.p.env.delete(slot);
            out.push(step);
          }
        } finally {
          this.invocationDepth--;
        }
        continue;
      }
      if (e.op === 'pyDictAssign') {
        const [value, base, key] = args;
        const path = copy(q);
        const updated = base.type?.kind === 'Map' && typeof key.constant === 'string'
          ? updateCollection(path.env, base, key, value)
          : {deps:[],gap:'Dictionary assignment needs a local dictionary and known string key'};
        out.push({p:path,v:updated});
        continue;
      }
      if (e.op === 'method' && ['set', 'add', 'delete'].includes(String(e.value))) {
        const [base, key, value] = args;
        const isMap = e.value === 'set' && base.type?.kind === 'Map' && args.length === 3;
        const isSet = e.value === 'add' && base.type?.kind === 'Set' && args.length === 2;
        const path = copy(q);
        if (e.value === 'delete' && base.entries && args.length === 2) {
          const env = new Map([
            ['#base', base],
            ['#key', key],
          ]);
          const has = evalExpr(
            {
              ...e,
              value: 'has',
              args: [
                { op: 'var', value: '#base', args: [], loc: e.loc },
                { op: 'var', value: '#key', args: [], loc: e.loc },
              ],
            },
            env,
            old,
            { language: this.svc.fn.language },
          );
          const updated = updateCollection(path.env, base, key, key, true);
          out.push({ p: path, v: updated.gap ? updated : has });
          continue;
        }
        const result =
          isMap || isSet
            ? updateCollection(path.env, base, key, value ?? key)
            : { deps: [], gap: 'Unsupported collection mutation' };
        out.push({ p: path, v: result });
        continue;
      }
      if (e.op === 'call' && e.value === '@process.spawnSync') {
        const cases = processOutcomes(this.svc.terms, args);
        if (typeof cases === 'string') out.push({ p: stopped(q, cases), v: unknown });
        else
          for (const c of cases) {
            const path = this.branch({ ...q, entry: false }, c.condition);
            const key =
              'environment.spawnSync.' +
              e.loc.line +
              '.' +
              e.loc.column +
              '.' +
              Object.keys(q.environment ?? {}).length;
            path.environment = { ...q.environment, [key + '.outcome']: '"' + c.name + '"' };
            const code = c.value.fields?.error.fields?.code.term;
            if (code) path.environment[key + '.error.code'] = code;
            out.push({
              p: c.rejection ? { ...path, status: 'reject', reason: 'UnknownException' } : path,
              v: c.value,
            });
          }
        continue;
      }
      if (e.op === 'call' && e.awaited && String(e.value).startsWith('@fs.')) {
        const name = String(e.value).slice(4);
        const valid =
          args[0]?.sort === 'String' &&
          (name === 'readFile'
            ? args.length === 2 && args[1].constant === 'utf8'
            : name === 'writeFile'
              ? args.length === 2 && args[1].sort === 'String'
              : args.length === 1);
        if (!valid) {
          out.push({ p: stopped(q, 'Unsupported fs/promises arguments for ' + name), v: unknown });
          continue;
        }
        const v = this.svc.terms.fresh(
          { kind: ['mkdtemp', 'readFile'].includes(name) ? 'String' : 'Undefined' },
          name,
        );
        const success = this.svc.terms.fresh({ kind: 'Bool' }, name + '_fulfilled').term!;
        out.push(
          { p: this.branch({ ...q, entry: false }, success), v },
          {
            p: {
              ...this.branch(q, opposite(success)),
              entry: false,
              status: 'reject',
              reason: 'UnknownException',
            },
            v: unknown,
          },
        );
        continue;
      }
      if (e.op === 'call' && e.awaited && ['@Promise.resolve', '@Promise.reject'].includes(String(e.value))) {
        const v = args[0];
        if (!v || v.gap || !(v.sort || ['Null', 'Undefined'].includes(v.type?.kind ?? '')))
          out.push({ p: stopped(q, v?.gap ?? 'Awaited value may be a thenable'), v: unknown });
        else if (e.value === '@Promise.reject')
          out.push({ p: { ...q, status: 'reject', reason: 'PromiseRejection' }, v: unknown });
        else out.push({ p: q, v });
        continue;
      }
      if (e.op === 'call') {
        if (this.svc.sourceCall) {
          out.push(...await this.svc.sourceCall(e, args, q));
          continue;
        }
        const target = this.svc.definition(String(e.value));
        if (target && this.stack.includes(target.symbol) && args.some((v) => v.recursiveInput && v.borrowedElement)) {
          out.push({p: stopped(q, 'Recursive call on a symbolic record needs a structural termination argument'), v: unknown});
          continue;
        }
        const knownMapping = target && !this.svc.resolve(target.symbol)?.complete && readOnlyCallback(target) &&
          args.some((value,i)=>target.params[i] && hasConcreteDictionary(value,target.params[i].type));
        if (
          target &&
          (this.stack.includes(target.symbol) || target.receiver || target.captures || knownMapping || inlineCallback && target.effect === 'pure' || this.inspectPureBodies && readOnlyCallback(target)) &&
          !target.async &&
          !target.unsafe &&
          !e.awaited &&
          !target.clauses.some((c) => c.kind === 'require') &&
          (!target.clauses.length || this.stack.includes(target.symbol)) &&
          (target.captures || ['pure', 'local_mutation'].includes(target.effect)) &&
          args.length === target.params.length &&
          (!e.argNames || target.params.every((param, i) => param.name === e.argNames![i])) &&
          !args.some((v, i) => v.gap || (target.language === 'typescript' && v.type?.kind === 'Undefined' &&
              target.defaults?.[target.params[i].name]))
        ) {
          const reach = await this.svc.query([...q.conditions, ...q.facts.map((f) => f.term)], e.loc, false);
          if (reach.status === 'unsat') continue;
          if (++this.work.calls > Math.min(this.svc.maxStates, 1024)) {
            out.push({ p: stopped(q, 'Function call budget exhausted'), v: unknown });
            continue;
          }
          if (this.stack.length >= Math.min(this.svc.maxDepth, 16)) {
            out.push({
              p: stopped(q, 'Call depth exhausted at ' + [...this.stack, target.symbol].join(' -> ')),
              v: unknown,
            });
            continue;
          }
          const env = new Map(target.params.map((param, i) => [param.name, args[i]] as const));
          const captures = target.captures ?? [];
          if (
            captures.some(
              (name) =>
                !q.env.has(name) ||
                (this.svc.fn.symbol !== target.symbol && !this.svc.fn.nested?.includes(target)),
            ) ||
            (target.captures &&
              args.some((v) => !v.sort && !v.fields && !['Undefined', 'Null'].includes(v.type?.kind ?? '')))
          ) {
            out.push({
              p: stopped(q, 'Unsupported closure binding or mutable call argument at ' + target.symbol),
              v: unknown,
            });
            continue;
          }
          // writePath updates every binding that shares a record, even after the parameter is rebound.
          const recordArgs = target.captures ? args.filter((v) => v.fields) : [];
          recordArgs.forEach((v, i) => env.set('#callerArg' + i, v));
          for (const name of captures) env.set(name, q.env.get(name)!);
          const callee = new Flow({ ...this.svc, fn: target }, [...this.stack, target.symbol], this.work);
          const frame: Path = {
            ...copy(q),
            env,
            entry: false,
            guards: [],
            decisions: [],
            snapshots: new Map(),
          };
          for (const exit of await callee.block([frame], target.body)) {
            const r = {
              ...q,
              conditions: exit.conditions,
              facts: exit.facts,
              trace: exit.trace,
              missing: exit.missing,
              entry: false,
              status: exit.status === 'return' ? ('active' as const) : exit.status,
              reason: exit.reason,
              gapTrace: exit.gapTrace,
            };
            if (
              r.status !== 'gap' &&
              recordArgs.some((v, i) => exit.env.get('#callerArg' + i)?.fields !== v.fields)
            ) {
              out.push({
                p: stopped(r, 'Mutation of a caller-owned closure argument at ' + target.symbol),
                v: unknown,
              });
              continue;
            }
            if (r.status === 'gap') {
              out.push({ p: r, v: unknown });
              continue;
            }
            r.env = new Map(q.env);
            for (const name of captures) {
              const prior = q.env.get(name)!;
              const value = exit.env.get(name)!;
              if (value === prior) continue;
              // Replacing a captured reference with another object requires identity tracking.
              if (
                (!prior.sort && !prior.entries) ||
                (prior.entries && !prior.entries.every((entry,i) => value.entries?.[i] === entry)) ||
                (prior.entries &&
                  [...q.env].some(
                    ([k, v]) => k !== name && containsCollection(v, prior.entries),
                  ))
              ) {
                r.status = 'gap';
                r.reason = 'Aliased or rebound closure object ' + name;
                break;
              }
              r.env.set(name, value);
            }
            out.push({
              p: r,
              v: exit.result ?? {
                type: { kind: target.language === 'python' ? 'Null' : 'Undefined' },
                deps: [],
              },
            });
          }
          continue;
        }
        const frame = {
          conditions: q.conditions,
          facts: q.facts,
          loc: e.loc,
          preconditions: this.svc.pre,
          missing: q.missing,
        };
        const service = {
          ...this.svc,
          emit: (data: Parameters<CallServices['emit']>[0]) =>
            this.svc.emit({ ...data, source_map: [...q.trace, e.loc, ...(data.source_map ?? [])] }),
        };
        for (const c of await applyCall(e, args, frame, service)) {
          let r = copy(q);
          r.entry = false;
          r.conditions = [...q.conditions, ...c.conditions];
          r.facts = [...q.facts, ...c.facts];
          for (const [key, v] of c.updates ?? []) {
            const gap = this.aliasGap(r, key) ?? writePath(r.env, key, v).gap;
            if (gap) {
              r = stopped(r, gap);
              break;
            }
          }
          if (c.missing)
            r.missing = [
              ...q.missing,
              {
                terms: [...leaves(c.value), ...[...(c.updates?.values() ?? [])].flatMap(leaves)],
                provided: c.missing,
              },
            ];
          if (c.gap) r = { ...stopped(r, c.gap), gapTrace: c.gapTrace };
          else if (r.status === 'active' && c.event === 'reject')
            r = { ...r, status: 'reject', reason: c.reason ?? 'UnknownException' };
          out.push({ p: r, v: c.value, returnedFromCall: r.status === 'active' });
        }
        continue;
      }
      let r = q;
      if (divisors.has(e.op) && args[0]?.sort === 'Int' && args[1]?.sort === 'Int' && args[1].term) {
        await this.svc.division(q, e, args[1]);
        const zero = `(= ${args[1].term} 0)`;
        out.push({
          p: {
            ...this.branch(q, zero),
            status: 'reject',
            reason: this.svc.fn.language === 'python' ? 'ZeroDivisionError' : 'RangeError',
          },
          v: unknown,
        });
        r = this.branch(q, opposite(zero));
      }
      const env = new Map(r.env);
      const rewritten = e.args.map((arg, i) => {
        const key = `#operand${i}`;
        env.set(key, args[i]);
        const ref = { op: 'var', value: key, args: [], loc: arg.loc };
        if (['lambda', 'int', 'float', 'str', 'bool'].includes(arg.op)) return arg;
        return ['fieldInit', 'spread', 'dictSpread', 'recordSpread'].includes(arg.op) ? { ...arg, args: [ref] } : ref;
      });
      out.push(...this.evaluationPaths(r, this.evaluatePure({ ...e, args: rewritten }, env, r.conditions)));
    }
    return out;
  }
  private async feasibleWithoutGuarantees(p:Path, loc:Loc):Promise<boolean> {
    const seen=this.work.feasible.get(p.conditions);
    if (seen!==undefined) return seen;
    const feasible=(await this.svc.query(p.conditions,loc,false)).status!=='unsat';
    this.work.feasible.set(p.conditions,feasible);
    return feasible;
  }
  async block(paths: Path[], body: Stmt[]): Promise<Path[]> {
    for (const [index,s] of body.entries()) {
      const out: Path[] = [];
      for (const p of paths) {
        // Do not enumerate descendants of contradictions between input choices. Omitting call
        // guarantees here keeps all paths that could require an external exclusion certificate.
        if (paths.length>=8 && !await this.feasibleWithoutGuarantees(p,s.loc)) continue;
        if (p.status !== 'active') out.push(p);
        else if (this.splits > this.svc.maxStates)
          out.push(stopped(p, `symbolic path budget exhausted before line ${s.loc.line}`));
        else {
          const paths = await this.statement({ ...p, trace: [...p.trace, s.loc] }, s,body,index);
          this.splits += Math.max(0, paths.length - 1);
          out.push(...paths);
        }
      }
      paths = out;
    }
    return paths;
  }
  private async iterateItems(q: Path, s: Stmt, v: Value, items: Value[]): Promise<Path[]> {
    const target = s.target!;
    let paths = [copy(q)];
    const iteratorKey = '#liveIterator' + s.loc.line + '_' + s.loc.column;
    if (v.viewOf || v.entries || v.items)
      paths[0].env.set(iteratorKey, {viewOf:v.viewOf ?? v, deps:[]});
    for (const item of items) {
      for (const path of paths)
        if (path.status === 'active') {
          path.env.set(target, item.hole ? { ...item, hole: false } : item);
          if (this.svc.fn.language === 'typescript') path.env.set('#iterationFrame', { deps: [], parentIteration: q.env.get('#iterationFrame') });
        }
      paths = (await this.block(paths, s.body ?? [])).map((p) =>
        p.status === 'continue' ? { ...p, status: 'active' } : p,
      );
    }
    for (const path of paths) {
      path.env.delete(iteratorKey);
      const outer = q.env.get('#iterationFrame');
      if (outer) path.env.set('#iterationFrame', outer);
      else path.env.delete('#iterationFrame');
    }
    if (this.svc.fn.language === 'typescript')
      for (const path of paths) {
        const prior = q.env.get(target);
        if (prior) path.env.set(target, prior);
        else path.env.delete(target);
      }
    return paths.map((p) => (p.status === 'break' ? { ...p, status: 'active' as const } : p));
  }

  private async iterateSingletonSet(q: Path, s: Stmt, set: Value): Promise<Path[]> {
    const source = set.setSource!;
    const length = source.sequenceLength!.term!;
    const lookup = source.sequenceLookup!;
    const ordinary = lookup.ordinary().term!;
    const one = this.branch(q, `(and ${ordinary} (= ${length} 1))`);
    const out = [
      this.branch(q, `(and ${ordinary} (= ${length} 0))`),
      stopped(this.branch(q, opposite(ordinary)), 'Set construction may invoke a custom sequence iterator'),
      stopped(this.branch(q, `(and ${ordinary} (> ${length} 1))`),
        'Set iteration over two or more input elements needs an invariant for duplicates and order'),
    ];
    if ((await this.svc.query(one.conditions, s.loc, false)).status === 'unsat') return out;
    // A previously read symbolic position may alias zero. Do not introduce an independent slot for it.
    if (lookup.slots.length && lookup.slots[0].position !== '0')
      return [...out, stopped(one, 'Singleton iteration needs a consistent first indexed element')];
    const slot = lookup.slot('0');
    const consume = (path: Path, item: Value) =>
      this.iterateItems(path, s, {type:set.type, entries:[{key:item, value:item}], deps:set.deps}, [item]);
    out.push(...await consume(slot.present ? this.branch(one, slot.present.term!) : one, slot.value));
    // The native Array iterator yields undefined at a hole, even though map skips that position.
    if (slot.present) out.push(...await consume(this.branch(one, opposite(slot.present.term!)),
      {type:{kind:'Undefined'}, deps:source.deps}));
    return out;
  }

  private async statement(p: Path, s: Stmt, continuation:Stmt[], index:number): Promise<Path[]> {
    if (s.kind === 'select') {
      if (!s.expr || !s.target || !s.selection || s.body?.some(arm => arm.kind !== 'case'))
        return [stopped(p, 'Invalid selection')];
      const branches = selectionBranches(s);
      const out: Path[] = [];
      for (const {p: q, v} of await this.expression(s.expr, p)) {
        if (q.status !== 'active' || v.gap) {
          out.push(q.status === 'active' ? stopped(q, v.gap!) : q);
          continue;
        }
        const frame = copy(q);
        frame.env.set(s.target, v);
        for (const selected of await this.block([frame], branches)) {
          const exit = copy(selected);
          exit.env.delete(s.target);
          if (s.selection === 'fallthrough' && exit.status === 'break') exit.status = 'active';
          out.push(exit);
        }
      }
      return out;
    }
    if (s.kind === 'break' || s.kind === 'continue') return [{ ...p, status: s.kind }];
    if (s.kind === 'pass' || (s.kind === 'assert' && !this.svc.asserts)) return [p];
    if (s.kind === 'unsupported') return [stopped(p, s.reason ?? 'unsupported statement')];
    if (s.kind === 'raise') return [{ ...p, status: 'reject', reason: s.reason ?? 'UnknownException' }];
    if (s.kind === 'try') {
      const out: Path[] = [];
      for (const q of await this.block([p], s.body ?? [])) {
        let resolved: Path[] = [q];
        if (q.status === 'reject') {
          const handler = s.handlers?.find(h => handlesException(h.type, q.reason, this.svc.fn.language));
          if (handler) resolved = await this.block([{ ...q, status: 'active', reason: '' }], handler.body);
          else if (q.reason === 'UnknownException' && s.handlers?.length)
            resolved = [stopped(q, 'exception class unavailable for handler matching')];
        } else if (q.status === 'active') resolved = await this.block([q], s.otherwise ?? []);
        for (const r of resolved) {
          if (!s.final?.length || r.status === 'gap') {
            out.push(r);
            continue;
          }
          const cleanup = copy(r);
          const pending = `#pendingReturn_${s.loc.line}_${s.loc.column}`;
          if (r.status === 'return' && r.result) cleanup.env.set(pending, r.result);
          for (const f of await this.block([{ ...cleanup, status: 'active', reason: '' }], s.final)) {
            const value = f.env.get(pending) ?? r.result;
            f.env.delete(pending);
            out.push(f.status === 'active' ? { ...f, status: r.status, reason: r.reason, result: value } : f);
          }
        }
      }
      return out;
    }
    const e = s.expr ?? {
      op: this.svc.fn.language === 'python' ? 'null' : 'undefined',
      args: [],
      loc: s.loc,
    };
    const out: Path[] = [];
    const comparisonUse=(x:Expr,parent=''):boolean => x.op==='var' && x.value===s.target
      ? ['==','!=','typeof','truth','not'].includes(parent) : x.args.every(arg=>comparisonUse(arg,x.op));
    const comparisonStatement=(next:Stmt):boolean => (!next.expr || comparisonUse(next.expr)) &&
      [next.body,next.otherwise,next.final,...(next.handlers ?? []).map(h=>h.body)].every(group=>!group || group.every(comparisonStatement));
    const compactRead=continuation===this.svc.fn.body && s.kind==='assign' && !!s.target && ['index','pyDictGet'].includes(e.op) &&
      !this.svc.fn.nested?.some(fn=>fn.captures?.includes(s.target!)) &&
      continuation.slice(index+1).every(comparisonStatement);
    const steps = await this.expression(e, p,false,compactRead);
    for (const { p: q, v: value, returnedFromCall } of
      (s.kind === 'if' || s.kind === 'assert' ? this.truthOperands(steps) : steps)) {
      const v =
        s.kind === 'if' || s.kind === 'assert' ? truth(value, this.svc.fn.language === 'python') : value;
      if (q.status !== 'active') {
        out.push(q);
        continue;
      }
      // A statement can discard an opaque return value after the call's effects
      // and exit have been checked. A rejected or incomplete call stops above.
      if (s.kind === 'expr' && e.op === 'call' && returnedFromCall) {
        out.push({ ...q, entry: false });
        continue;
      }
      if (v.gap) {
        out.push(stopped(q, v.gap));
        continue;
      }
      if (s.kind === 'each') {
        const python = this.svc.fn.language === 'python';
        const iterable = !python || v.type?.kind !== 'Map' ? iterationValues(v)
          : v.entries?.every(e => typeof e.key.constant === 'string' && !e.deleted)
            ? {items:[...new Map(v.entries.map(e=>[e.key.constant,e.key])).values()],deps:v.deps}
            : {gap:'Dictionary iteration requires known keys',deps:v.deps};
        if (!s.target || iterable.gap) {
          out.push(stopped(q, iterable.gap ?? 'Missing iteration binding'));
          continue;
        }
        if (!iterable.items) {
          // Inductive transfer for a single scalar counter increment. No iteration reads the element.
          const step = s.body?.length === 1 ? s.body[0] : undefined;
          const name = step?.target, rhs = step?.expr;
          const counter = name && q.env.get(name);
          const countOnly = step?.kind === 'assign' && name && !name.includes('.') && name !== s.target &&
              rhs?.op === '+' && rhs.args[0]?.op === 'var' && rhs.args[0].value === name &&
              rhs.args[1]?.op === (python ? 'int' : 'float') && rhs.args[1].value === '1' &&
              counter && (python ? counter.sort === 'Int' : counter.sort === 'Float64' && counter.constant === 0);
          const source = v.setSource;
          if (!countOnly && source?.sequenceLength?.term && source.sequenceLookup) {
            out.push(...await this.iterateSingletonSet(q, s, v));
            continue;
          }
          const length = iterable.sequenceLength;
          if (!length?.term) {
            out.push(stopped(q,'Iteration requires a sequence with a known length bound'));
            continue;
          }
          const empty = `(= ${length.term} 0)`;
          out.push(this.branch(q,empty));
          const nonempty = this.branch(q,opposite(empty));
          if (countOnly) {
            const term = python ? `(+ ${counter.term} ${length.term})` : `((_ to_fp 11 53) RNE (to_real ${length.term}))`;
            nonempty.env.set(name,{sort:counter.sort,type:counter.type,term, deps:[...counter.deps,...length.deps],
              integerLength:python ? undefined : length});
            if (python) nonempty.env.set(s.target,{deps:v.deps,gap:'Loop target needs the last element of the sequence'});
            out.push(nonempty);
          } else out.push(stopped(nonempty,'Iteration of a nonempty sequence of unknown length needs a loop invariant'));
          continue;
        }
        out.push(...await this.iterateItems(q, s, v, iterable.items));
        continue;
      }
      if (
        s.kind === 'return' &&
        this.svc.fn.async &&
        this.svc.fn.language === 'typescript' &&
        !v.sort &&
        !(v.plain && v.fields && !Object.hasOwn(v.fields, 'then')) &&
        !['Null', 'Undefined'].includes(v.type?.kind ?? '')
      ) {
        out.push(stopped(q, 'Async return may assimilate an unmodeled thenable'));
        continue;
      }
      if (s.kind === 'return') {
        out.push({ ...q, status: 'return', result: v });
        continue;
      }
      if (s.kind === 'assign' && s.target) {
        const r = copy(q),
          source = pathName(e);
        const isSnapshot =
          q.entry &&
          source &&
          readPath(this.svc.terms.initial, source).term === v.term &&
          (!!v.term || (v.type?.kind === 'Record' && !v.type.mutable));
        if (isSnapshot && !s.target.includes('.')) r.snapshots.set(s.target, source);
        else r.snapshots.delete(s.target);
        const alias = this.aliasGap(r, s.target);
        if (alias) {
          out.push(stopped(r, alias));
          continue;
        }
        const assigned = writePath(r.env, s.target, v);
        if (assigned?.gap && s.target.includes('.')) {
          out.push(stopped(r, assigned.gap));
          continue;
        }
        r.entry =
          !!isSnapshot && !s.target.includes('.') && !this.svc.fn.params.some((x) => x.name === s.target);
        out.push(r);
        continue;
      }
      if (s.kind === 'expr') {
        out.push(v.gap ? stopped(q, v.gap) : { ...q, entry: false });
        continue;
      }
      if (v.sort !== 'Bool' || !v.term) {
        out.push(stopped(q, v.gap ?? 'unsupported branching condition'));
        continue;
      }
      if (s.kind === 'assert') {
        out.push(this.branch(q, v.term, effectful(e) ? undefined : e), {
          ...this.branch(q, opposite(v.term), undefined, negate(e)),
          status: 'reject',
          reason: 'AssertionError',
        });
      } else if (s.kind === 'if') {
        for (const [flag, body] of [
          [true, s.body ?? []],
          [false, s.otherwise ?? []],
        ] as const) {
          if ((v.term === 'true' && !flag) || (v.term === 'false' && flag)) continue;
          const guard = rejects(flag ? s.otherwise : s.body) && !effectful(e);
          const r = this.branch(
            q,
            flag ? v.term : opposite(v.term),
            guard ? (flag ? e : negate(e)) : undefined,
            flag ? e : negate(e),
          );
          if (!guard && !rejects(body)) r.entry = false;
          // Preserve counterfactual returns when the remaining block is short and pure: their
          // values can establish a clause without any dependency on the call guarantee.
          const complex = (stmt: Stmt): boolean =>
            !['pass', 'return', 'raise', 'assign', 'if'].includes(stmt.kind) ||
            (!!stmt.expr && effectful(stmt.expr)) ||
            (stmt.body ?? []).some(complex) ||
            (stmt.otherwise ?? []).some(complex);
          if (
            e.op === 'call' &&
            r.facts.length &&
            (body.some(complex) || continuation.slice(index + 1).some(complex)) &&
            (await this.svc.query([...r.conditions, ...r.facts.map((f) => f.term)], s.loc, false)).status === 'unsat'
          ) {
            // A call guarantee can rule out this entire continuation. Keep one prefix so the
            // clause checker can minimize and report its certificate dependencies.
            if ((await this.svc.query(r.conditions, s.loc, false)).status !== 'unsat')
              out.push(stopped(r, 'Branch excluded by verified call guarantees'));
            continue;
          }
          out.push(...(await this.block([r], body)));
        }
      } else out.push(stopped(q, 'unsupported control flow'));
    }
    return out;
  }
}
