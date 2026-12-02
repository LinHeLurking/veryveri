import { replaySequence } from './sequences.js';
import { replayFold } from './fold.js';
import { createHash } from 'node:crypto';
import type { Clause, Evidence, Expr, Fn, Loc, RunContext, SourceIR } from '../ir.js';
import { makeEvidence, trustedScope } from '../evidence/index.js';
import { projectCollectionConditions, type CallSummary, type SummaryFact } from './calls.js';
import { Flow, type Fact, type Path } from './flow.js';
import { display, GuardMatcher, project, purePredicate, variable } from './guards.js';
import { Solver, type QueryResult } from './solver.js';
import { inputShapes, type InputShape } from './shapes.js';
import { floating, Terms, type Value } from './values.js';

type Row = Partial<Evidence> & Pick<Evidence, 'judgment' | 'predicate' | 'source_origin'>;
const all = (xs: string[]) => (xs.length > 1 ? `(and ${xs.join(' ')})` : (xs[0] ?? 'true'));
const any = (xs: string[]) => (xs.length > 1 ? `(or ${xs.join(' ')})` : (xs[0] ?? 'false'));
const unique = <T>(xs: T[]) => [...new Set(xs)];
const integer = (n: number) => (n < 0 ? `(- ${-n})` : String(n));
const completed = (e: Evidence) => !!e.own_level && e.completion && e.policy_result !== 'violated';
const usable = (rows: Evidence[]) => rows.length > 0 && rows.every(completed);
function backend(q: Pick<QueryResult, 'artifact' | 'resultArtifact' | 'version' | 'reason'>) {
  return {
    backend_artifact: q.artifact,
    backend_result_artifact: q.resultArtifact,
    tool_versions: { z3: q.version },
    stop_reason: q.reason,
  };
}
function observe(value: Value | undefined, path: string, observed: Record<string, string>) {
  if (value?.term) observed[path] = value.term;
  if (value?.foldState) {
    observe(value.foldState.sequence,path+'.#source',observed);
    observe(value.foldState.seed,path+'.#seed',observed);
    observe(value.foldState.template,path+'.#template',observed);
    return;
  }
  if (value?.type?.kind==='Map' && value.entries?.every(x=>typeof x.key.constant==='string' && !x.deleted))
    value.entries.forEach((x,i)=>observe(x.value,path+'.#entry'+i,observed));
  if(value?.splitSource){
    observed[path+'.#splitText']=value.splitSource.text.term!;
    observed[path+'.length']=value.sequenceLength!.term!;
  }
  value?.items?.forEach((v, i) => observe(v, path + '[' + i + ']', observed));
  for (const [key, field] of Object.entries(value?.fields ?? {})) observe(field, `${path}.${key}`, observed);
}
function calleeNames(fn: Fn): Set<string> {
  const names = new Set<string>();
  const locals = new Map((fn.nested ?? []).map(local => [local.symbol,local]));
  function expr(e: Expr) {
    if (e.op === 'call' || e.op === 'callback') {
      const symbol = String(e.value);
      if (!names.has(symbol)) {
        names.add(symbol);
        const local = locals.get(symbol);
        if (local) body(local.body);
      }
    }
    e.args.forEach(expr);
  }
  function body(ss: Fn['body']) {
    for (const s of ss) {
      if (s.expr) expr(s.expr);
      body(s.body ?? []);
      body(s.otherwise ?? []);
      body(s.final ?? []);
      for (const h of s.handlers ?? []) body(h.body);
    }
  }
  body(fn.body);
  return names;
}
class Analyzer {
  readonly terms: Terms;
  readonly solver: Solver;
  readonly guards: GuardMatcher;
  readonly requires: Clause[];
  readonly pre: string[] = [];
  readonly preGaps: string[] = [];
  readonly bounds: Record<string, [number, number]> = {};
  readonly limits: string[] = [];
  readonly cache = new Map<string, Promise<QueryResult>>();
  readonly rows: Evidence[] = [];
  readonly summary: CallSummary;
  readonly scope: string;
  readonly baseline: string[];
  private byIdentity = new Map<string, Evidence>();
  constructor(
    readonly fn: Fn,
    readonly ctx: RunContext,
    readonly resolve: (id: string) => CallSummary | undefined,
    readonly shape: InputShape,
    readonly definition: (symbol: string) => Fn | undefined,
  ) {
    this.terms = new Terms(fn, shape.types);
    Object.assign(this.bounds, shape.lengths);
    this.solver = new Solver(ctx, fn);
    this.guards = new GuardMatcher(this.terms, fn);
    this.requires = fn.clauses.filter((c) => c.kind === 'require');
    for (const c of this.requires) {
      const v = purePredicate(c.expr, this.terms.initial, this.terms.initial, this.fn.language);
      if (v.term) this.pre.push(v.term);
      else this.preGaps.push(v.gap ?? 'unknown precondition');
    }
    if (
      fn.intent === 'bounded_proved' ||
      fn.bounds ||
      ctx.config.targets?.[fn.symbol] ||
      ctx.config.targets?.[fn.name]
    ) {
      const overrides = {
        ...fn.bounds,
        ...(ctx.config.targets?.[fn.symbol] ?? ctx.config.targets?.[fn.name])?.bounds,
      };
      const structural = Object.keys(overrides).some(
        (key) => key.endsWith('.length') || key.endsWith('.attributeDepth'),
      );
      const finite = (v: Value): boolean =>
        v.fields
          ? Object.values(v.fields).every(finite)
          : ['Literal', 'Int', 'Bool', 'Null', 'Undefined'].includes(v.type?.kind ?? '');
      for (const [name, v] of this.terms.initial)
        if (!structural && !finite(v))
          this.preGaps.push(`finite input domain unavailable for ${name} (${v.type?.kind ?? 'unknown'})`);
      for (const [name, term] of Object.entries(this.terms.inputs)) {
        if (
          this.terms.declarations.get(term) !== 'Int' ||
          (structural && !overrides[name]) ||
          name.endsWith('.#tag') ||
          name.endsWith('.#keyCount') || name.endsWith('.#distinct') ||
          (name.endsWith('.length') && !overrides[name])
        )
          continue;
        const [lo, hi] = overrides[name] ?? ctx.config.bounds;
        this.bounds[name] = [lo, hi];
        this.limits.push(`(<= ${integer(lo)} ${term})`, `(<= ${term} ${integer(hi)})`);
      }
      for (const key of Object.keys(overrides))
        if (
          !this.bounds[key] &&
          !(
            key.endsWith('.length') &&
            shape.types.has(key.slice(0, -7)) &&
            shape.types.get(key.slice(0, -7))?.kind !== 'Seq'
          )
        )
          this.preGaps.push(`bound names an unavailable integer input: ${key}`);
    }
    this.scope = Object.keys(this.bounds).length
      ? `typed inputs with inclusive bounds ${JSON.stringify(this.bounds)}`
      : 'declared input types' +
        (shape.descriptions.length ? ' (' + shape.descriptions.join(', ') + ')' : '');
    this.baseline = [
      `parameter types: ${fn.params.map((p) => `${p.name}: ${p.type.kind}`).join(', ') || 'no parameters'}`,
    ];
    if (shape.types.size && fn.language === 'typescript')
      this.baseline.push('Standard ECMAScript values and built-ins');
    if (Object.keys(shape.lengths).some((k) => k.endsWith('.attributeDepth')))
      this.baseline.push('Well-formed standard CPython AST nodes, bounded consecutive Attribute.value links');
    else if ([...shape.types.values()].some(t => t.kind === 'Record' && t.astClass))
      this.baseline.push('Well-formed standard CPython AST nodes with their declared fields');
    this.baseline.push(...shape.descriptions, ...(fn.assumptions ?? []));
    if (fn.language === 'typescript' && Object.keys(shape.lengths).length)
      this.baseline.push(
        [...shape.types.values()].some((t) => t.kind === 'Seq' && t.elements)
          ? 'Standard arrays, including holes, with unmodified prototypes and ordinary data elements'
          : 'Standard dense arrays with typed own elements and unmodified built-in methods',
      );
    if (fn.language === 'python')
      this.baseline.push(`Python assertions ${ctx.config.asserts ? 'enabled' : 'disabled'}`);
    this.summary = { fn, facts: [], rejections: [], rejectReasons: [], complete: false, bounds: this.bounds };
  }
  get level() {
    return Object.keys(this.bounds).length || this.fn.intent === 'bounded_proved'
      ? ('bounded_proved' as const)
      : ('proved' as const);
  }
  private emit = (data: Row): Evidence => {
    const row = makeEvidence({
      symbol: this.fn.symbol,
      target_level: this.fn.intent ?? 'proved',
      max_downgrade: this.fn.budget,
      bounds: Object.keys(this.bounds).length ? this.bounds : null,
      scope: this.scope,
      assumptions: this.baseline,
      ...data,
    });
    // Source-distinct branches may have identical normalized conditions.
    const suffix = createHash('sha256')
      .update(
        JSON.stringify(
          this.shape.descriptions.length ? [row.source_map, this.shape.descriptions] : row.source_map,
        ),
      )
      .digest('hex')
      .slice(0, 10);
    row.claim_id += `-${suffix}`;
    const existing = this.byIdentity.get(row.claim_id);
    if (existing) return existing;
    this.byIdentity.set(row.claim_id, row);
    this.rows.push(row);
    return row;
  };
  private query = (
    conditions: string[],
    loc: Loc,
    observed: Record<string, string> = {},
    internalReachability = false,
  ): Promise<QueryResult> => {
    const assertions = unique([...conditions].filter((s) => s !== 'true'));
    const key = JSON.stringify([this.terms.declarations.size,this.terms.domain.length, assertions, observed,internalReachability ? null : loc]);
    let q = this.cache.get(key);
    if (!q) {
      q = this.solver.check(this.terms.declarations, assertions, observed, loc, this.terms.domain,internalReachability);
      this.cache.set(key, q);
    }
    return q;
  };
  private details(p: Path, extra: string[] = []) {
    return {
      path_condition: all([...p.conditions, ...p.facts.map((f) => f.term), ...extra]),
      source_map: [...p.trace, ...(p.gapTrace ?? []).map((frame) => frame.loc)],
      ...(p.gapTrace?.length ? { coverage_trace: p.gapTrace } : {}),
    };
  }
  private facts(p: Path) {
    return p.facts.map((f) => f.term);
  }
  private observed(p: Path) {
    const observed = { ...this.terms.inputs, ...p.environment };
    for (const [name, state] of this.terms.moduleStates)
      observed['module ' + name + ' matches initializer'] = state.term!;
    observe(p.result, 'result', observed);
    for (const param of this.fn.params) observe(p.env.get(param.name), `exit.${param.name}`, observed);
    return observed;
  }
  private model(q: QueryResult, p: Path) {
    const inputs = Object.fromEntries(Object.keys(this.terms.inputs).map((k) => [k, q.values[k]]));
    const read = (v: Value, key: string): unknown => {
      if(v.foldState) return replayFold(v.foldState,key,q.values,read);
      if(v.type?.kind==='Map' && v.entries?.every(x=>typeof x.key.constant==='string' && !x.deleted)) {
        const entries=v.entries.map((x,i)=>[x.key.constant,read(x.value,key+'.#entry'+i)]);
        return this.fn.language==='python' ? Object.fromEntries(entries) : {type:'map',entries};
      }
      if(v.splitSource && typeof q.values[key+'.#splitText']==='string'){
        const source=q.values[key+'.#splitText'] as string, start=v.sequenceOffset??0;
        const length=Number(q.values[key+'.length']);
        if (length>128) return {split:source,separator:v.splitSource.separator,start,length};
        return source.split(v.splitSource.separator).slice(start,start+length);
      }
      const tag = q.values[key + '.#tag'];
      if (v.alternatives && typeof tag === 'number' && v.alternatives[tag])
        return read(v.alternatives[tag].value, key + '.#' + tag);
      if (v.stringLookup?.reads.length && q.values[key + '.#ordinary'] === true) {
        const entries: [string, unknown][] = [];
        for (let i = 0; i < v.stringLookup.reads.length; i++) {
          const name = key + '.#lookup' + i;
          if (q.values[name + '.present'] === true && typeof q.values[name + '.key'] === 'string')
            entries.push([String(q.values[name + '.key']), q.values[name + '.value']]);
        }
        const length = q.values[key + '.#keyCount'];
        const object = Object.fromEntries(entries);
        if (typeof length === 'number' && length <= 128) {
          const observed = new Set(v.stringLookup.reads.map((_, i) => q.values[key + '.#lookup' + i + '.key']));
          for (let i = 0; Object.keys(object).length < length; i++) {
            const extra = 'unused_' + i;
            if (!observed.has(extra)) object[extra] = '';
          }
          if (v.mapCardinality) return { type:'map', entries:Object.entries(object) };
          if (
            q.values[key + '.#standardPrototype'] === false &&
            [...observed].some((k) => typeof k === 'string' && k in Object.prototype && !Object.hasOwn(object, k))
          )
            return { properties: object, prototype: null };
          return object;
        }
        return v.mapCardinality ? { type:'map', entries:Object.entries(object), size:length } : { entries: object, keyCount: length };
      }
      if (v.sequenceLookup && q.values[key+'.#ordinarySequence'] === true &&
          (q.values[key+'.#distinct'] === undefined || q.values[key+'.length'] === 1))
        return replaySequence(v,key,q.values,read);
      if (v.sequenceLength && q.values[key+'.length'] === 0) return [];
      if (v.singleRecord && q.values[key+'.length'] === 1 && q.values[key+'[0].#ordinaryRecord'] !== undefined) {
        if (q.values[key+'[0].#present'] === false) return [{type:'hole'}];
        if (q.values[key+'[0].#ordinaryRecord'] === true) return [read(v.singleRecord().value,key+'[0]')];
      }
      if (v.distinctCount && v.type?.kind === 'Seq') {
        const length = q.values[key + '.length'], count = q.values[key + '.#distinct'];
        if (typeof length === 'number' && typeof count === 'number' && length <= 128) {
          const kind = v.type.items[0].kind;
          return Array.from({ length }, (_, i) => {
            const index = i % count;
            if (kind === 'Bool') return index === 2 ? {type:'hole'} : Boolean(index);
            return kind === 'String' ? String(index) : index;
          });
        }
        if (count !== undefined) return { length, distinct: count };
      }
      if (v.items) return v.items.map((item, i) => read(item, key + '[' + i + ']'));
      if (v.fields) {
        const fields = Object.fromEntries(Object.entries(v.fields).map(([name, item]) =>
          [name, read(item, key + '.' + name)]));
        if (v.type?.kind === 'Record' && typeof v.type.syntaxKind === 'number')
          fields.kind = v.type.syntaxKind;
        if (v.type?.kind === 'Record' && v.type.astClass) fields['#astClass'] = v.type.astClass;
        return fields;
      }
      if (v.hole) return { type: 'hole' };
      if (v.type?.kind === 'NonNumber') return { type: 'non-number' };
      if (v.type?.kind === 'Null') return null;
      if (v.type?.kind === 'Undefined') return { type: 'undefined' };
      if (v.mapCardinality) return { type:'map', size:q.values[key + '.#keyCount'] ?? 0 };
      if (v.type?.kind === 'RuntimeTag' && v.type.tag === 'function') return {type:'function'};
      if (v.ownKeyCount) {
        const kind = v.type?.kind === 'Map' ? 'dict' : q.values[key + '.#kind'];
        const count = q.values[key + '.#keyCount'];
        if ((kind === 'object' || kind === 'dict') && q.values[key + '.#ordinary'] === true && typeof count === 'number') {
          if (count > 32 || kind === 'dict') return { type: kind, keyCount: count };
          return Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), null]));
        }
        if (kind === 'null') return null;
        if (kind !== undefined) return { type: kind };
      }
      return q.values[key];
    };
    for (const [key, v] of this.terms.initial)
      if (v.fields || v.items || v.mapCardinality || v.type?.kind === 'RuntimeTag' && v.type.tag === 'function' || (v.sequenceLookup && q.values[key+'.#ordinarySequence'] !== undefined) || v.singleRecord && q.values[key+'[0].#ordinaryRecord'] !== undefined || v.stringLookup?.reads.length || (v.distinctCount && q.values[key + '.#distinct'] !== undefined) || ['Null', 'Undefined'].includes(v.type?.kind ?? ''))
        inputs[key] = read(v, key);
    return {
      inputs,
      ...((p.environment || this.terms.moduleStates.size) ? {
        environment: Object.fromEntries([
          ...Object.keys(p.environment ?? {}),
          ...[...this.terms.moduleStates.keys()].map(name => 'module ' + name + ' matches initializer'),
        ].map(k => [k, q.values[k]])),
      } : {}),
      result: p.result ? read(p.result, 'result') : q.values.result,
      state: Object.fromEntries(Object.entries(q.values).filter(([k]) => !(k in this.terms.inputs))),
      path: p.trace,
    };
  }
  private async judge(
    data: Row,
    p: Path,
    pred: Value,
    extra: string[] = [],
    level = this.level,
  ): Promise<Evidence | undefined> {
    const base = [...p.conditions, ...extra];
    const facts = this.facts(p);
    const loc = data.source_origin;
    const reachable = await this.query([...base, ...facts], loc);
    const details = this.details(p, extra);
    const row = {
      ...data,
      ...details,
      source_map: unique([loc, ...details.source_map, ...(data.source_map ?? [])]),
    };
    if (reachable.status === 'unsat') {
      if (!facts.length || (await this.query(base, loc)).status === 'unsat') return;
      // An otherwise feasible exit may be excluded only by a call guarantee.
      // Check the clause itself without that guarantee to avoid attributing
      // unrelated tautologies to the external dependency.
      let used = p.facts.slice(),
        proof = reachable;
      const goal = pred.term && p.status !== 'gap' ? [...base, `(not ${pred.term})`] : base;
      for (const fact of p.facts) {
        const rest = used.filter((f) => f !== fact);
        const trial = await this.query([...goal, ...rest.map((f) => f.term)], loc);
        if (trial.status === 'unsat') {
          used = rest;
          proof = trial;
        }
      }
      return this.emit({
        ...row,
        ...backend(proof),
        own_level: level,
        dependencies: unique(used.flatMap((f) => f.dependencies)),
        dependency_scopes: Object.assign({}, ...used.map((f) => f.dependency_scopes)),
        stop_reason: 'unreachable exit under verified call guarantees',
      });
    }
    const gap = p.status === 'gap' ? p.reason : pred.gap;
    if (reachable.status === 'unknown' || gap || !pred.term || this.preGaps.length)
      return this.emit({
        ...row,
        ...backend(reachable),
        completion: false,
        coverage_gaps: unique(
          [gap ?? '', ...this.preGaps, reachable.status === 'unknown' ? reachable.reason : ''].filter(
            Boolean,
          ),
        ),
        policy_result: 'unknown',
      });
    const counter = [...base, `(not ${pred.term})`];
    let q = await this.query([...counter, ...facts], loc, this.observed(p));
    if (q.status === 'unknown')
      return this.emit({ ...row, ...backend(q), coverage_gaps: [q.reason], policy_result: 'unknown' });
    if (q.status === 'sat') {
      const needed = p.missing.filter((m) =>
        m.terms.some((t) => [pred.term!, ...p.conditions].some((s) => s.includes(t))),
      );
      if (needed.length) {
        const reason = `Required ${data.predicate}. Available ${needed.map((m) => m.provided).join(', ')}`;
        if (needed.some((m) => m.provided.includes('outside bounded scope')))
          return this.emit({
            ...row,
            ...backend(q),
            policy_result: 'unmet',
            completion: false,
            coverage_gaps: [`${reason}; uncovered inputs ${JSON.stringify(this.model(q, p).inputs)}`],
          });
        const fixed = Object.entries(this.terms.inputs).map(([name, term]) => {
          const v = q.values[name];
          const sort = this.terms.declarations.get(term);
          const text =
            sort === 'Float64'
              ? floating(Number(v)).term
              : sort === 'String'
                ? `"${Array.from(String(v).split(''), (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`).join('')}"`
                : String(v).replace(/^-(\d+)$/, '(- $1)');
          return `(= ${term} ${text})`;
        });
        const witness = [...fixed, ...extra, `(not ${all([...p.conditions, `(not ${pred.term})`])})`];
        const forced = await this.query([...witness, ...facts], loc);
        if (forced.status === 'unsat') {
          let used = p.facts.slice();
          for (const f of [...used]) {
            const rest = used.filter((x) => x !== f);
            if ((await this.query([...witness, ...rest.map((x) => x.term)], loc)).status === 'unsat')
              used = rest;
          }
          return this.emit({
            ...row,
            ...backend(q),
            policy_result: 'violated',
            completion: true,
            counterexample: this.model(q, p),
            dependencies: unique(used.flatMap((f) => f.dependencies)),
            dependency_scopes: Object.assign({}, ...used.map((f) => f.dependency_scopes)),
          });
        }
        return this.emit({
          ...row,
          ...backend(q),
          policy_result: 'violated',
          completion: true,
          stop_reason: `Missing call guarantee. ${reason}`,
          dependencies: unique(p.facts.flatMap((f) => f.dependencies)),
          dependency_scopes: Object.assign({}, ...p.facts.map((f) => f.dependency_scopes)),
        });
      }
      return this.emit({
        ...row,
        ...backend(q),
        policy_result: 'violated',
        completion: true,
        counterexample: this.model(q, p),
      });
    }
    let used = p.facts.slice();
    for (const fact of p.facts) {
      const rest = used.filter((f) => f !== fact);
      const without = await this.query([...counter, ...rest.map((f) => f.term)], loc, this.observed(p));
      if (without.status === 'unsat') {
        used = rest;
        q = without;
      }
    }
    return this.emit({
      ...row,
      ...backend(q),
      own_level: level,
      dependencies: unique([...pred.deps, ...used.flatMap((f) => f.dependencies)]),
      dependency_scopes: Object.assign({}, ...used.map((f) => f.dependency_scopes)),
    });
  }
  private async absence(paths: Path[], extra: string[], loc: Loc) {
    let used = unique(paths.flatMap((p) => p.facts));
    const reach = (kept: Fact[]) =>
      any(
        paths.map((p) =>
          all([...p.conditions, ...p.facts.filter((f) => kept.includes(f)).map((f) => f.term)]),
        ),
      );
    let q = await this.query([...this.limits, ...extra, reach(used)], loc);
    if (q.status === 'unsat')
      for (const f of [...used]) {
        const rest = used.filter((x) => x !== f);
        const trial = await this.query([...this.limits, ...extra, reach(rest)], loc);
        if (trial.status === 'unsat') {
          used = rest;
          q = trial;
        }
      }
    return {
      q,
      dependencies: unique(used.flatMap((f) => f.dependencies)),
      dependency_scopes: Object.assign({}, ...used.map((f) => f.dependency_scopes)),
    };
  }
  private async division(p: Path, e: Expr, denom: Value) {
    await this.judge(
      {
        judgment: 'division_domain',
        predicate: `${display(e.args[1])} != 0`,
        source_origin: e.loc,
        observation_events: ['operation'],
        applicability: 'integer division on legal inputs',
      },
      p,
      { term: `(distinct ${denom.term} 0)`, sort: 'Bool', deps: denom.deps },
      this.pre,
    );
  }
  excludedEntry?: Evidence;
  private async consistency(): Promise<boolean> {
    if (!this.requires.length) return true;
    const q = await this.query(this.pre, this.requires[0].loc);
    const contradictory = q.status === 'unsat';
    if (contradictory && this.shape.descriptions.length) {
      this.excludedEntry = this.emit({
        judgment: 'entry_partition',
        predicate: 'No legal entry in this input shape',
        source_origin: this.requires[0].loc,
        source_map: this.requires.map((c) => c.loc),
        observation_events: ['entry'],
        applicability: this.scope,
        own_level: this.level,
        ...backend(q),
      });
      return true;
    }
    this.emit({
      judgment: 'entry_satisfiability',
      predicate: this.requires.map((c) => c.text).join(' AND '),
      source_origin: this.requires[0].loc,
      source_map: this.requires.map((c) => c.loc),
      observation_events: ['entry'],
      applicability: 'existence of a legal typed input',
      scope: this.shape.descriptions.length ? this.scope : 'declared input types',
      bounds: this.shape.descriptions.length ? this.bounds : null,
      ...backend(q),
      ...(contradictory
        ? { policy_result: 'violated', completion: true, stop_reason: 'contradictory entry requirements' }
        : q.status === 'sat' && !this.preGaps.length
          ? { own_level: 'proved' }
          : { policy_result: 'unknown', coverage_gaps: this.preGaps.length ? this.preGaps : [q.reason] }),
    });
    return !contradictory;
  }
  private projectInputs(p: Path): Expr[] {
    return [
      ...p.decisions.map((g) => project(g, p, this.terms, true)).filter((expr): expr is Expr => !!expr),
      ...projectCollectionConditions(p.conditions, this.terms, this.fn.loc),
    ];
  }
  private async postcondition(c: Clause, paths: Path[], inferred = false) {
    const reject = c.reject,
      event = reject ? 'reject' : 'return';
    const allRows: Evidence[] = [];
    const extra = reject ? [] : this.pre;
    for (const p of paths.filter((p) => p.status === event || p.status === 'gap')) {
      const env = new Map(p.env);
      if (p.result) env.set('result', p.result);
      const pred = purePredicate(c.expr, env, this.terms.initial, this.fn.language,p.conditions);
      const judgment = inferred
        ? 'implicit_postcondition'
        : reject
          ? 'reject_postcondition'
          : 'normal_postcondition';
      const base = {
        judgment,
        predicate: c.text,
        source_origin: c.loc,
        observation_events: [event],
        applicability: reject ? 'actual escaping rejection' : 'normal return on legal inputs',
      };
      const row = await this.judge(base, p, pred, extra);
      if (!row) continue;
      if (completed(row) && !row.stop_reason.startsWith('unreachable exit')) {
        const match = await this.guards.match(p, c, this.query);
        if (match) {
          // A source check establishes a runtime guarantee at this observation point.
          const detail = this.emit({
            ...base,
            ...this.details(p, extra),
            judgment: reject ? 'reject_guard' : 'exit_guard',
            own_level: 'runtime_checked',
            source_map: [c.loc, ...p.trace, ...match.locations],
            ...backend(match.checked),
          });
          row.own_level = row.effective_level = 'runtime_checked';
          row.dependencies = unique([...row.dependencies, detail.claim_id]);
          row.dependency_scopes = {
            ...row.dependency_scopes,
            [detail.claim_id]: { covered: true, required: row.path_condition, provided: detail.scope },
          };
        }
      }
      this.summary.pathInputs ??= new Map();
      this.summary.pathInputs.set(row.claim_id, this.projectInputs(p));
      allRows.push(row);
    }
    if (!allRows.length && !inferred && (reject || !this.summary.never)) {
      const branch = await this.absence(
        paths.filter((p) => p.status === event || p.status === 'gap'),
        extra,
        c.loc,
      );
      const base = {
        judgment: reject ? 'reject_postcondition' : 'normal_postcondition',
        predicate: c.text,
        source_origin: c.loc,
        source_map: [c.loc, ...paths.flatMap((p) => p.trace)],
        observation_events: [event],
        applicability: `no reachable ${event} exit within ${this.scope}`,
        ...backend(branch.q),
        dependencies: branch.dependencies,
        dependency_scopes: branch.dependency_scopes,
      };
      if (!reject && this.shape.descriptions.length && !this.preGaps.length && branch.q.status === 'unsat')
        this.emit({ ...base, own_level: this.level, stop_reason: 'No normal return for this input shape' });
      else if (reject && branch.q.status === 'unsat' && !this.preGaps.length)
        this.emit({
          ...base,
          own_level: this.level,
          stop_reason: 'no rejection exits in the checked domain',
        });
      else
        this.emit({
          ...base,
          policy_result: 'unknown',
          coverage_gaps: [
            branch.q.status === 'unknown' ? branch.q.reason : `no reachable normal exit in ${this.scope}`,
          ],
        });
    }
    if (allRows.some(completed)) this.summary.facts.push({ expr: c.expr, event, evidence: allRows });
    return allRows;
  }
  private async rejection(c: Clause, paths: Path[]) {
    const pred = purePredicate(c.expr, this.terms.initial, this.terms.initial, this.fn.language);
    const rows: Evidence[] = [];
    const base = {
      judgment: 'rejection',
      predicate: c.text,
      source_origin: c.loc,
      observation_events: ['reject', 'return'],
      applicability: `input violates ${display(c.expr)}; no normal exit`,
    };
    for (const p of paths.filter((p) => p.status === 'return' || p.status === 'gap')) {
      const row = await this.judge(base, p, pred);
      if (row) rows.push(row);
    }
    if (!rows.length) {
      const { q, dependencies, dependency_scopes } = await this.absence(
        paths.filter((p) => p.status === 'return' || p.status === 'gap'),
        pred.term ? [`(not ${pred.term})`] : [],
        c.loc,
      );
      rows.push(
        this.emit({
          ...base,
          ...backend(q),
          source_map: [c.loc, ...paths.flatMap((p) => p.trace)],
          dependencies,
          dependency_scopes,
          ...(q.status === 'unsat' && pred.term
            ? { own_level: this.level }
            : { coverage_gaps: [pred.gap ?? q.reason] }),
        }),
      );
    }
    if (usable(rows)) this.summary.rejections!.push({ expr: c.expr, evidence: rows });
  }
  private async never(paths: Path[]) {
    if (
      this.shape.descriptions.length ||
      this.fn.intent === 'bounded_proved' ||
      this.limits.length ||
      this.preGaps.length
    )
      return;
    const outputs = paths.filter((p) => p.status === 'return' || p.status === 'gap');
    const { q, dependencies, dependency_scopes } = await this.absence(outputs, this.pre, this.fn.loc);
    if (q.status !== 'unsat') return;
    const qEntry = await this.query(this.pre, this.fn.loc);
    if (qEntry.status !== 'sat') return;
    const row = this.emit({
      judgment: 'never',
      predicate: 'Never',
      source_origin: this.fn.loc,
      source_map: unique([this.fn.loc, ...paths.flatMap((p) => p.trace)]),
      observation_events: ['return'],
      applicability: 'all legal typed inputs; normal exit unreachable',
      own_level: 'proved',
      dependencies,
      dependency_scopes,
      ...backend(q),
    });
    this.summary.never = row.claim_id;
    for (const c of this.fn.clauses.filter((c) => c.kind === 'ensure' && !c.reject))
      this.emit({
        judgment: 'normal_postcondition',
        predicate: c.text,
        source_origin: c.loc,
        source_map: [c.loc, ...row.source_map],
        observation_events: ['return'],
        applicability: 'explicit normal ensure conflicts with Never',
        policy_result: 'violated',
        completion: true,
        dependencies: [row.claim_id],
        dependency_scopes: {
          [row.claim_id]: { covered: true, required: all(this.pre), provided: row.scope },
        },
        ...backend(q),
        stop_reason: 'explicit normal ensure conflicts with proved Never',
      });
  }
  private async entryGuards(paths: Path[]) {
    for (const c of this.requires)
      for (const p of paths) {
        const reach = await this.query([...this.pre, ...p.conditions, ...this.facts(p)], c.loc);
        if (reach.status === 'unsat') continue;
        const matched = p.status !== 'gap' && (await this.guards.match(p, c, this.query));
        const row = {
          judgment: 'entry_guard',
          predicate: c.text,
          source_origin: c.loc,
          observation_events: ['entry'],
          applicability: 'before computation or observable effects',
          ...this.details(p),
        };
        if (matched)
          this.emit({
            ...row,
            ...backend(matched.checked),
            own_level: 'runtime_checked',
            source_map: [c.loc, ...matched.locations, ...p.trace],
          });
        else if (this.fn.intent === 'runtime_checked')
          this.emit({
            ...row,
            ...backend(reach),
            policy_result: 'unmet',
            completion: false,
            coverage_gaps: ['entry guard coverage or implication unavailable'],
          });
      }
  }
  private implicit(paths: Path[]): Clause[] {
    const candidates = new Map<string, Clause>();
    for (const p of paths)
      if (p.status === 'return')
        for (const g of p.guards) {
          const e = project(g, p, this.terms);
          if (!e) continue;
          const text = `implicit ensure ${display(e)}`;
          candidates.set(text, { kind: 'ensure', text, expr: e, loc: g.expr.loc, reject: false });
        }
    return [...candidates.values()];
  }
  private async implicitReject(paths: Path[], feasible: Path[]) {
    const exits = feasible.filter((p) => p.status === 'reject');
    if (!exits.length || feasible.some((p) => p.status === 'gap')) return;
    const candidates = new Map<string, Expr>();
    for (const p of exits)
      for (const choice of p.decisions) {
        const input = project(choice, p, this.terms, true);
        if (input) {
          const e = { op: 'old', args: [input], loc: input.loc };
          candidates.set(display(e), e);
        }
      }
    for (const name of Object.keys(this.terms.inputs).filter((name) => name.includes('.'))) {
      const e = variable(name, this.fn.loc);
      const same = { op: '==', args: [e, { op: 'old', args: [e], loc: e.loc }], loc: e.loc };
      candidates.set(display(same), same);
    }
    for (const [predicate, expr] of candidates) {
      let holds = true;
      for (const p of exits) {
        const value = purePredicate(expr, p.env, this.terms.initial, this.fn.language,p.conditions);
        if (
          !value.term ||
          (await this.query([...p.conditions, ...this.facts(p), `(not ${value.term})`], expr.loc)).status !==
            'unsat'
        ) {
          holds = false;
          break;
        }
      }
      if (holds)
        await this.postcondition(
          {
            kind: 'ensure',
            text: `implicit ensure ${predicate} on reject`,
            expr,
            loc: expr.loc,
            reject: true,
          },
          paths,
          true,
        );
    }
  }
  private async trust() {
    const { fn } = this;
    const trust = trustedScope(fn, this.ctx);
    const missing = [
      !fn.modifies && 'modifies',
      !fn.raises && 'raises',
      !fn.trustReason && 'reason',
      !fn.clauses.some((c) => c.kind === 'ensure') && 'ensure',
    ].filter(Boolean);
    if (missing.length) {
      this.emit({
        judgment: 'trusted_contract',
        predicate: 'unsafe declaration',
        source_origin: fn.loc,
        coverage_gaps: [`incomplete unsafe interface: ${missing.join(', ')}`],
        trusted_scopes: [trust],
      });
      return;
    }
    this.summary.complete = true;
    this.summary.rejectReasons = fn.raises === 'none' ? [] : fn.raises!.split(/[|,]/).map((x) => x.trim());
    if (fn.raises === 'none')
      this.summary.noReject = [
        this.emit({
          judgment: 'reject_unreachable',
          predicate: 'raises none',
          source_origin: fn.loc,
          observation_events: ['reject'],
          applicability: 'declared exception behavior on valid inputs',
          own_level: this.level,
          trusted_scopes: [trust],
          assumptions: [...this.baseline, trust.reason],
          stop_reason: 'explicit trust declaration',
        }),
      ];
    const declare = (c: Clause) => {
      const event = c.reject ? 'reject' : 'return';
      const row = this.emit({
        judgment:
          c.kind === 'require' ? 'rejection' : c.reject ? 'reject_postcondition' : 'normal_postcondition',
        predicate: c.text,
        source_origin: c.loc,
        source_map: [fn.loc, c.loc],
        observation_events: [event],
        applicability: 'explicit trusted interface',
        own_level: this.level,
        assumptions: [...this.baseline, `trusted contract: ${trust.reason}`],
        trusted_scopes: [trust],
        stop_reason: 'explicit trust declaration',
      });
      if (c.kind === 'ensure') this.summary.facts.push({ expr: c.expr, event, evidence: [row] });
      else this.summary.rejections!.push({ expr: c.expr, evidence: [row] });
    };
    for (const c of fn.clauses) if (c.kind === 'ensure' || c.reject) declare(c);
    if (fn.modifies === 'none')
      for (const path of Object.keys(this.terms.inputs).filter((name) => name.includes('.'))) {
        const e = variable(path, fn.loc),
          expr: Expr = { op: '==', args: [e, { op: 'old', args: [e], loc: fn.loc }], loc: fn.loc };
        for (const reject of [false, true])
          declare({ kind: 'ensure', expr, text: `modifies none: ${display(expr)}`, loc: fn.loc, reject });
      }
  }
  async run(): Promise<void> {
    if (!(await this.consistency())) return;
    const flow = new Flow({
      terms: this.terms,
      fn: this.fn,
      proofLevel: this.level,
      resolve: this.resolve,
      query: (conditions, loc, observeInputs = true) => this.query(conditions, loc, observeInputs ? this.terms.inputs : {}, !observeInputs),
      emit: this.emit,
      asserts: this.ctx.config.asserts,
      maxStates: this.ctx.config.maxStates,
      maxDepth: this.ctx.config.maxDepth,
      definition: this.definition,
      pre: this.pre,
      division: this.division.bind(this),
    });
    const paths = await flow.run(this.limits);
    if (this.fn.unsafe) {
      await this.trust();
      for (const c of this.fn.clauses.filter((c) => c.kind === 'ensure'))
        for (const p of paths.filter((p) => p.status === (c.reject ? 'reject' : 'return'))) {
          const env = new Map(p.env);
          if (p.result) env.set('result', p.result);
          await this.judge(
            {
              judgment: 'trusted_body_check',
              predicate: c.text,
              source_origin: c.loc,
              observation_events: [p.status],
              applicability: 'supported body of trusted implementation',
            },
            p,
            purePredicate(c.expr, env, this.terms.initial, this.fn.language,p.conditions),
            c.reject ? [] : this.pre,
          );
        }
      return;
    }
    // Drop only states that Z3 certifies unreachable. Preserve every inconclusive exit.
    const feasible: Path[] = [];
    for (const p of paths) {
      const q = await this.query([...p.conditions, ...this.facts(p)], p.trace.at(-1) ?? this.fn.loc, {}, true);
      if (q.status !== 'unsat') feasible.push(p);
    }
    this.summary.complete = !this.preGaps.length && feasible.every((p) => p.status !== 'gap');
    if (!this.summary.complete && !this.preGaps.length)
      this.summary.modeledReturns = feasible.filter(p => p.status === 'return').map(p => this.projectInputs(p));
    if (!this.preGaps.length)
      this.summary.incompleteInputs = feasible
        .filter((p) => p.status === 'gap')
        .map((p) => ({
          inputs: this.projectInputs(p),
          trace: [
            { symbol: this.fn.symbol, loc: p.trace.at(-1) ?? this.fn.loc, reason: p.reason },
            ...(p.gapTrace ?? []),
          ],
        }));
    this.summary.rejectReasons = unique(feasible.filter((p) => p.status === 'reject').map((p) => p.reason));
    this.summary.validRejectReasons = [];
    for (const p of feasible.filter((p) => p.status === 'reject')) {
      const reach = await this.query(
        [...this.pre, ...p.conditions, ...this.facts(p)],
        p.trace.at(-1) ?? this.fn.loc,
      );
      if (reach.status !== 'unsat' && !this.summary.validRejectReasons.includes(p.reason))
        this.summary.validRejectReasons.push(p.reason);
    }
    if (
      this.summary.complete &&
      !this.summary.validRejectReasons.length &&
      paths.some((p) => p.status === 'reject' && p.facts.length)
    ) {
      const { q, dependencies, dependency_scopes } = await this.absence(
        paths.filter((p) => p.status === 'reject' || p.status === 'gap'),
        this.pre,
        this.fn.loc,
      );
      if (q.status === 'unsat' && dependencies.length)
        this.summary.noReject = [
          this.emit({
            judgment: 'reject_unreachable',
            predicate: 'no escaping rejection',
            source_origin: this.fn.loc,
            source_map: [this.fn.loc, ...paths.flatMap((p) => p.trace)],
            observation_events: ['reject'],
            applicability: 'legal typed inputs',
            ...backend(q),
            own_level: this.level,
            dependencies,
            dependency_scopes,
          }),
        ];
    }
    await this.entryGuards(feasible);
    for (const c of this.requires.filter((c) => c.reject)) await this.rejection(c, paths);
    await this.never(paths);
    for (const c of this.fn.clauses.filter((c) => c.kind === 'ensure')) await this.postcondition(c, paths);
    await this.implicitReject(paths, feasible);
    for (const c of this.implicit(feasible)) {
      // A rejected implicit candidate describes a bypass; it is not a source contract violation.
      const prior = this.rows.length;
      const rows = await this.postcondition(c, paths, true);
      if (!usable(rows))
        for (const row of this.rows.slice(prior))
          if (row.judgment === 'implicit_postcondition' && row.policy_result === 'violated') {
            row.policy_result = 'unknown';
            row.counterexample = null;
            row.completion = false;
            row.coverage_gaps.push('inferred guard bypassed on this exit');
            row.stop_reason = 'incomplete implicit guard';
          }
    }
    for (const p of feasible.filter((p) => p.status === 'gap'))
      if (!this.fn.clauses.some((c) => c.kind === 'ensure'))
        this.emit({
          judgment: 'coverage',
          predicate: p.reason,
          source_origin: p.trace.at(-1) ?? this.fn.loc,
          ...this.details(p),
          coverage_gaps: [p.reason],
        });
  }
}
/** Check callees before their callers. An unresolved recursive edge remains opaque. */
export async function analyzeFunctions(irs: SourceIR[], ctx: RunContext): Promise<Evidence[]> {
  const allFns = irs.flatMap((ir) => ir.functions);
  const bySymbol = new Map(allFns.map((fn) => [fn.symbol, fn]));
  for (const fn of allFns) for (const local of fn.nested ?? []) bySymbol.set(local.symbol, local);
  const summaries = new Map<string, CallSummary>();
  const active = new Set<Fn>();
  const rows: Evidence[] = [];
  function resolve(_fn: Fn, id: string) {
    return bySymbol.get(id);
  }
  async function visit(fn: Fn) {
    if (summaries.has(fn.symbol) || active.has(fn)) return;
    active.add(fn);
    for (const id of calleeNames(fn)) {
      const callee = resolve(fn, id);
      if (callee && !callee.captures) await visit(callee);
    }
    const bounds = {
      ...fn.bounds,
      ...(ctx.config.targets?.[fn.symbol] ?? ctx.config.targets?.[fn.name])?.bounds,
    };
    const variants = inputShapes(fn, bounds, ctx.config.maxStates);
    const fallback: InputShape = { types: new Map(), descriptions: [], lengths: {} };
    const shapes = typeof variants === 'string' || fn.unsafe ? [fallback] : variants;
    const exclusions: Evidence[] = [];
    const certified: NonNullable<CallSummary['variants']> = [];
    for (const shape of shapes) {
      const analyzer = new Analyzer(
        fn,
        ctx,
        (id) => summaries.get(id),
        shape,
        (id) => bySymbol.get(id),
      );
      if (typeof variants === 'string') analyzer.preGaps.push(variants);
      await analyzer.run();
      rows.push(...analyzer.rows);
      if (analyzer.excludedEntry) exclusions.push(analyzer.excludedEntry);
      certified.push({ types: shape.types, summary: analyzer.summary });
      if (!shape.descriptions.length) summaries.set(fn.symbol, analyzer.summary);
    }
    if (exclusions.length && exclusions.length === shapes.length) {
      const requirements = fn.clauses.filter((c) => c.kind === 'require');
      rows.push(
        makeEvidence({
          symbol: fn.symbol,
          judgment: 'entry_satisfiability',
          predicate: requirements.map((c) => c.text).join(' AND '),
          source_origin: requirements[0].loc,
          source_map: requirements.map((c) => c.loc),
          observation_events: ['entry'],
          applicability: 'existence of a legal input across all checked shapes',
          scope: 'union of checked input shapes',
          bounds,
          completion: true,
          policy_result: 'violated',
          dependencies: exclusions.map((r) => r.claim_id),
          stop_reason: 'All checked input shapes contradict the entry requirements',
        }),
      );
    }
    if (!summaries.has(fn.symbol))
      summaries.set(fn.symbol, {
        fn,
        variants: certified,
        facts: [],
        rejectReasons: [],
        complete: false,
        bounds: {},
      });
    active.delete(fn);
  }
  for (const fn of allFns) await visit(fn);
  return rows;
}
