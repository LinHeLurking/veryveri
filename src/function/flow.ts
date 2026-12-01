import type { Expr, Fn, Loc, Stmt } from '../ir.js';
import { applyCall, type CallCase, type CallServices } from './calls.js';
import { evalExpr, readPath, writePath, type Terms, type Value } from './values.js';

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
  facts: Fact[];
  guards: Guard[];
  decisions: Guard[];
  trace: Loc[];
  status: 'active' | 'return' | 'reject' | 'gap';
  reason: string;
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
const effectful = (e: Expr): boolean => e.op === 'call' || divisors.has(e.op) || e.args.some(effectful);
const unknown: Value = { deps: [], gap: 'no expression value' };
interface Step {
  p: Path;
  v: Value;
}
export class Flow {
  private splits = 0;
  constructor(private svc: Services) {}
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
    return paths.map((p) => (p.status === 'active' ? { ...p, status: 'return', result: { deps: [] } } : p));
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
    if (e.op === 'null') return [{ p, v: { deps: [] } }];
    if (!effectful(e)) return [{ p, v: evalExpr(e, p.env, old) }];
    if ((e.op === 'and' || e.op === 'or' || e.op === 'ite') && e.args.length >= 2) {
      const out: Step[] = [];
      for (const { p: q, v } of await this.expression(e.args[0], p)) {
        if (q.status !== 'active' || v.sort !== 'Bool' || !v.term) {
          out.push({
            p: q.status === 'active' ? stopped(q, v.gap ?? 'unsupported conditional truth value') : q,
            v,
          });
          continue;
        }
        for (const flag of [true, false]) {
          const r = this.branch(q, flag ? v.term : opposite(v.term));
          if (e.op === 'ite') out.push(...(await this.expression(e.args[flag ? 1 : 2], r)));
          else if (flag === (e.op === 'and')) {
            const tail = e.args.slice(1);
            out.push(...(await this.expression(tail.length === 1 ? tail[0] : { ...e, args: tail }, r)));
          } else out.push({ p: r, v: { term: String(flag), sort: 'Bool', deps: v.deps } });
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
        for (const step of await this.expression(arg.op === 'fieldInit' ? arg.args[0] : arg, state.p))
          next.push({ p: step.p, args: [...state.args, step.v] });
      }
      states = next;
    }
    const out: Step[] = [];
    for (const { p: q, args } of states) {
      if (q.status !== 'active') {
        out.push({ p: q, v: unknown });
        continue;
      }
      if (e.op === 'call') {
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
          if (c.gap) r = stopped(r, c.gap);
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
    const e = s.expr ?? { op: 'null', args: [], loc: s.loc };
    const out: Path[] = [];
    for (const { p: q, v } of await this.expression(e, p)) {
      if (q.status !== 'active') {
        out.push(q);
        continue;
      }
      if (v.gap) {
        out.push(stopped(q, v.gap));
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
