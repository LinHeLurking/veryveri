import type { Expr, Fn, Loc, Stmt } from '../ir.js';
import { processOutcomes } from './process.js';
import { applyCall, type CallCase, type CallServices } from './calls.js';
import {
  evalExpr,
  readPath,
  writePath,
  truth,
  sameKey,
  indexCases,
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
  return v.term ? [v.term] : Object.values(v.fields ?? {}).flatMap(leaves);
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
function rejects(body: Stmt[] = []): boolean {
  return (
    body.some((s) => s.kind !== 'pass') &&
    body.every((s, i) => s.kind === 'pass' || (i === body.length - 1 && s.kind === 'raise'))
  );
}
const divisors = new Set(['//', '%', 'truncdiv', 'truncmod', '/']);
const effectful = (e: Expr): boolean =>
  e.op !== 'lambda' &&
  (e.op === 'call' ||
    e.op === 'callback' ||
    e.op === 'jsAnd' ||
    e.op === 'jsOr' ||
    (e.op === 'index' && (e.value === 'python' || !['int', 'float', 'str'].includes(e.args[1].op))) ||
    divisors.has(e.op) ||
    (e.op === 'method' && ['set', 'add', 'delete', 'filter', 'get'].includes(String(e.value))) ||
    e.args.some(effectful));
const unknown: Value = { deps: [], gap: 'no expression value' };
interface Step {
  p: Path;
  v: Value;
}
export class Flow {
  private splits = 0;
  constructor(
    private svc: Services,
    private stack: string[] = [svc.fn.symbol],
    private work = { calls: 0 },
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
    const paths = await this.block([p], this.svc.fn.body);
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
    q.conditions = [...p.conditions, cond];
    if (guard) q.guards = [...p.guards, { expr: guard, term: cond, env: new Map(p.env), entry: p.entry }];
    if (decision)
      q.decisions = [...p.decisions, { expr: decision, term: cond, env: new Map(p.env), entry: p.entry }];
    return q;
  }
  private async expression(e: Expr, p: Path): Promise<Step[]> {
    const old = this.svc.terms.initial;
    if (e.op === 'index' && (e.value === 'python' || !['int', 'float', 'str'].includes(e.args[1].op))) {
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
          const options = indexCases(receiver.v, index.v, e.value === 'python');
          if (!options) {
            out.push({ p: index.p, v: { deps: [], gap: 'Unsupported sequence or index type' } });
            continue;
          }
          if (options.length > Math.min(this.svc.maxStates, 257)) {
            out.push({ p: stopped(index.p, 'Sequence index path budget exhausted'), v: unknown });
            continue;
          }
          for (const option of options) {
            const path = this.branch(index.p, option.condition);
            out.push({
              p: option.error ? { ...path, status: 'reject', reason: option.error } : path,
              v: option.value,
            });
          }
        }
      }
      return out;
    }
    if (e.op === 'method' && e.value === 'map' && e.args[1]?.op === 'callback' && e.args.length === 2) {
      const [receiver, callback] = e.args;
      const fn = this.svc.definition(String(callback.value));
      if (!fn || fn.async || fn.params.length !== 1)
        return [{ p, v: { deps: [], gap: 'Unsupported map callback signature' } }];
      const out: Step[] = [];
      for (const { p: path, v: base } of await this.expression(receiver, p)) {
        if (path.status !== 'active' || !base.items) {
          out.push({ p: path, v: { deps: [], gap: base.gap ?? 'map requires a bounded sequence' } });
          continue;
        }
        let cases: Step[] = [{ p: path, v: { type: e.type, items: [], deps: base.deps } }];
        const slot = '#map' + e.loc.line + '_' + e.loc.column;
        for (const item of base.items) {
          const next: Step[] = [];
          for (const c of cases) {
            if (c.p.status !== 'active') {
              next.push(c);
              continue;
            }
            if (item.hole) {
              next.push({ p: c.p, v: { ...c.v, items: [...c.v.items!, item] } });
              continue;
            }
            const frame = copy(c.p);
            frame.env.set(slot, item);
            const call: Expr = {
              op: 'call',
              value: callback.value,
              args: [{ op: 'var', value: slot, loc: e.loc, args: [] }],
              loc: e.loc,
            };
            for (const step of await this.expression(call, frame)) {
              const result = copy(step.p);
              result.env.delete(slot);
              next.push({
                p: step.v.gap && result.status === 'active' ? stopped(result, step.v.gap) : result,
                v: { ...c.v, items: [...c.v.items!, step.v] },
              });
            }
          }
          if (next.length > Math.min(this.svc.maxStates, 256)) {
            cases = [{ p: stopped(path, 'Callback path budget exhausted'), v: unknown }];
            break;
          }
          cases = next;
        }
        out.push(...cases);
      }
      return out;
    }
    if (e.op === 'method' && e.value === 'filter' && e.args[1]?.op === 'lambda' && e.args.length === 2) {
      const out: Step[] = [];
      const [receiver, lambda] = e.args;
      for (const { p: path, v: base } of await this.expression(receiver, p)) {
        if (path.status !== 'active' || !base.items) {
          out.push({ p: path, v: { deps: [], gap: base.gap ?? 'filter requires a known sequence' } });
          continue;
        }
        let cases: Step[] = [{ p: path, v: { type: e.type, items: [], deps: base.deps } }];
        for (const item of base.items) {
          if (item.hole) continue;
          let partial = false;
          const local = new Map(path.env).set(String(lambda.value), item);
          const decision = evalExpr(lambda.args[0], local, old, {
            division: () => {
              partial = true;
            },
          });
          if (partial || decision.sort !== 'Bool' || !decision.term) {
            cases = [{ p: path, v: { deps: [], gap: decision.gap ?? 'Unsupported filter predicate' } }];
            break;
          }
          const next: Step[] = [];
          for (const c of cases) {
            if (decision.term !== 'false')
              next.push({ p: this.branch(c.p, decision.term), v: { ...c.v, items: [...c.v.items!, item] } });
            if (decision.term !== 'true') next.push({ p: this.branch(c.p, opposite(decision.term)), v: c.v });
          }
          if (next.length > Math.min(this.svc.maxStates, 256)) {
            cases = [{ p: path, v: { deps: [], gap: 'Filter exceeded symbolic path budget' } }];
            break;
          }
          cases = next;
        }
        out.push(...cases);
      }
      return out;
    }
    if (e.op === 'coalesce' && effectful(e)) {
      const out: Step[] = [];
      for (const left of await this.expression(e.args[0], p)) {
        if (left.p.status === 'active' && left.v.alternatives) {
          for (const choice of left.v.alternatives) {
            const path = this.branch(left.p, choice.condition);
            if (['Undefined', 'Null'].includes(choice.value.type?.kind ?? ''))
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
          ['Null', 'Undefined'].includes(left.v.type?.kind ?? '')
        )
          out.push(...(await this.expression(e.args[1], left.p)));
        else out.push(left);
      }
      return out;
    }
    if (!effectful(e)) return [{ p, v: evalExpr(e, p.env, old) }];
    if (['and', 'or', 'jsAnd', 'jsOr', 'ite'].includes(e.op) && e.args.length >= 2) {
      const out: Step[] = [];
      for (const { p: q, v: raw } of await this.expression(e.args[0], p)) {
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
          if (e.op === 'ite') out.push(...(await this.expression(e.args[flag ? 1 : 2], r)));
          else if (flag === (e.op === 'and' || e.op === 'jsAnd')) {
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
    for (const arg of e.args) {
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
        for (const step of await this.expression(arg.op === 'fieldInit' ? arg.args[0] : arg, state.p))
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
        [...this.svc.terms.initial.values()].some((v) => v.fields || v.items || v.entries || v.sequenceLength)
      ) {
        out.push({ p: stopped(q, 'Shared objects may change while awaiting settlement'), v: unknown });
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
        const target = this.svc.definition(String(e.value));
        if (
          target &&
          (this.stack.includes(target.symbol) || target.receiver || target.captures) &&
          !target.async &&
          !target.unsafe &&
          !e.awaited &&
          !target.clauses.some((c) => c.kind === 'require') &&
          (!target.clauses.length || this.stack.includes(target.symbol)) &&
          (target.captures || ['pure', 'local_mutation'].includes(target.effect)) &&
          args.length === target.params.length &&
          (!e.argNames || target.params.every((param, i) => param.name === e.argNames![i])) &&
          !args.some((v) => v.gap)
        ) {
          const reach = await this.svc.query([...q.conditions, ...q.facts.map((f) => f.term)], e.loc);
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
              args.some((v) => !v.sort && !['Undefined', 'Null'].includes(v.type?.kind ?? '')))
          ) {
            out.push({
              p: stopped(q, 'Unsupported closure binding or mutable call argument at ' + target.symbol),
              v: unknown,
            });
            continue;
          }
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
            r.env = new Map(q.env);
            for (const name of captures) {
              const prior = q.env.get(name)!;
              const value = exit.env.get(name)!;
              if (value === prior) continue;
              // Replacing a captured reference with another object requires identity tracking.
              if (
                (!prior.sort && !prior.entries) ||
                (prior.entries &&
                  [...q.env].some(
                    ([k, v]) => k !== name && (v.entries === prior.entries || v.items || v.fields),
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
          out.push({ p: r, v: c.value });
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
        if (arg.op === 'lambda') return arg;
        return arg.op === 'fieldInit' ? { ...arg, args: [ref] } : ref;
      });
      out.push({ p: r, v: evalExpr({ ...e, args: rewritten }, env, old) });
    }
    return out;
  }
  private async block(paths: Path[], body: Stmt[]): Promise<Path[]> {
    for (const s of body) {
      const out: Path[] = [];
      for (const p of paths) {
        if (p.status !== 'active') out.push(p);
        else if (this.splits > this.svc.maxStates)
          out.push(stopped(p, `symbolic path budget exhausted before line ${s.loc.line}`));
        else {
          const paths = await this.statement({ ...p, trace: [...p.trace, s.loc] }, s);
          this.splits += Math.max(0, paths.length - 1);
          out.push(...paths);
        }
      }
      paths = out;
    }
    return paths;
  }
  private async statement(p: Path, s: Stmt): Promise<Path[]> {
    if (s.kind === 'break' || s.kind === 'continue') return [{ ...p, status: s.kind }];
    if (s.kind === 'pass' || (s.kind === 'assert' && !this.svc.asserts)) return [p];
    if (s.kind === 'unsupported') return [stopped(p, s.reason ?? 'unsupported statement')];
    if (s.kind === 'raise') return [{ ...p, status: 'reject', reason: s.reason ?? 'UnknownException' }];
    if (s.kind === 'try') {
      const out: Path[] = [];
      for (const q of await this.block([p], s.body ?? [])) {
        let resolved: Path[] = [q];
        if (q.status === 'reject') {
          const handler = s.handlers?.find(
            (h) =>
              h.type === '*' ||
              h.type === q.reason ||
              ((h.type === 'Exception' || h.type === 'BaseException') &&
                this.svc.fn.language === 'python' &&
                q.reason !== 'UnknownException'),
          );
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
    for (const { p: q, v: value } of await this.expression(e, p)) {
      const v =
        s.kind === 'if' || s.kind === 'assert' ? truth(value, this.svc.fn.language === 'python') : value;
      if (q.status !== 'active') {
        out.push(q);
        continue;
      }
      if (v.gap) {
        out.push(stopped(q, v.gap));
        continue;
      }
      if (s.kind === 'each') {
        if (!v.items || !s.target) {
          out.push(stopped(q, 'Iteration requires a sequence with a known length bound'));
          continue;
        }
        let paths = [copy(q)];
        for (const item of v.items) {
          for (const path of paths)
            if (path.status === 'active') path.env.set(s.target, item.hole ? { ...item, hole: false } : item);
          paths = (await this.block(paths, s.body ?? [])).map((p) =>
            p.status === 'continue' ? { ...p, status: 'active' } : p,
          );
        }
        if (this.svc.fn.language === 'typescript')
          for (const path of paths) {
            const prior = q.env.get(s.target);
            if (prior) path.env.set(s.target, prior);
            else path.env.delete(s.target);
          }
        out.push(...paths.map((p) => (p.status === 'break' ? { ...p, status: 'active' as const } : p)));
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
          out.push(...(await this.block([r], body)));
        }
      } else out.push(stopped(q, 'unsupported control flow'));
    }
    return out;
  }
}
