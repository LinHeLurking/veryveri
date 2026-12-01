import type { Expr, Fn, Type } from '../ir.js';

type Sort = 'Int' | 'Bool' | 'String';
export interface Value {
  term?: string;
  sort?: Sort;
  fields?: Record<string, Value>;
  deps: string[];
  gap?: string;
  type?: Type;
}

export interface Hooks {
  call?: (e: Expr, args: Value[], when: string[]) => Value;
  division?: (e: Expr, denom: Value, when: string[]) => void;
  when?: string[];
}

function dependencies(values: Value[]): string[] {
  return [...new Set(values.flatMap((value) => value.deps))];
}

function depend(value: Value, sources: Value[]): Value {
  if (!sources.some((source) => source.deps.length)) return value;
  return { ...value, deps: dependencies([value, ...sources]) };
}

function gap(message: string, sources: Value[] = []): Value {
  return { gap: message, deps: dependencies(sources) };
}

function scalar(sort: Sort, term: string, sources: Value[] = []): Value {
  return { term, sort, type: { kind: sort }, deps: dependencies(sources) };
}

function integer(text: string): Value {
  if (!/^[+-]?\d+$/.test(text)) return gap('Invalid integer literal');
  const digits = text.replace(/^[+-]/, '').replace(/^0+(?=\d)/, '');
  return scalar('Int', text.startsWith('-') && digits !== '0' ? `(- ${digits})` : digits);
}

function literal(value: string | number | boolean): Value {
  if (typeof value === 'boolean') return scalar('Bool', String(value));
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? integer(String(value)) : gap('Inexact numeric literal');
  }
  let text = '"';
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code > 0x2ffff || (code >= 0xd800 && code <= 0xdfff)) return gap('String outside SMT Unicode domain');
    if (character === '"') text += '""';
    else if (character === '\\' || code < 32 || code > 126) text += `\\u{${code.toString(16)}}`;
    else text += character;
  }
  return scalar('String', `${text}"`);
}

export class Terms {
  readonly declarations = new Map<string, Sort>();
  readonly domain: string[] = [];
  readonly inputs: Record<string, string> = Object.create(null);
  readonly initial = new Map<string, Value>();

  constructor(fn: Fn) {
    for (const param of fn.params) this.initial.set(param.name, this.allocate(param.type, param.name, true));
  }

  fresh(type: Type, label: string): Value {
    return this.allocate(type, label, false);
  }

  private allocate(type: Type, label: string, input: boolean): Value {
    if (type.kind === 'Record') {
      const fields = Object.fromEntries(
        Object.entries(type.fields).map(([key, field]) => [
          key,
          this.allocate(field, `${label}.${key}`, input),
        ]),
      );
      return { type, fields, deps: [] };
    }
    const members = type.kind === 'Literal' ? type.values.map(literal) : [];
    const sort = type.kind === 'Literal' ? members[0]?.sort : type.kind;
    if (
      (sort !== 'Int' && sort !== 'Bool' && sort !== 'String') ||
      members.some((member) => member.sort !== sort)
    ) {
      return { ...gap(`Unsupported type ${type.kind} at ${label}`), type };
    }
    const term = `v${this.declarations.size}_${label.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    this.declarations.set(term, sort);
    if (input) this.inputs[label] = term;
    if (members.length) {
      const choices = members.map((member) => `(= ${term} ${member.term})`);
      this.domain.push(choices.length === 1 ? choices[0] : `(or ${choices.join(' ')})`);
    }
    return { term, sort, type, deps: [] };
  }
}

function field(base: Value, name: string): Value {
  if (base.gap) return base;
  if (!base.fields || !Object.prototype.hasOwnProperty.call(base.fields, name))
    return gap(`Unknown field ${name}`, [base]);
  return depend(base.fields[name], [base]);
}

export function readPath(env: Map<string, Value>, target: string): Value {
  const [root, ...keys] = target.split('.');
  return keys.reduce(field, env.get(root) ?? gap(`Unknown variable ${root}`));
}

/** Rebuild current bindings sharing the receiver. Entry snapshots and sibling paths retain their old values. */
export function writePath(env: Map<string, Value>, target: string, value: Value): Value {
  const keys = target.split('.');
  const name = keys.pop()!;
  if (!keys.length) {
    env.set(name, value);
    return value;
  }
  const base = readPath(env, keys.join('.'));
  if (
    base.gap ||
    !base.fields ||
    (base.type?.kind === 'Record' && !base.type.mutable) ||
    !Object.prototype.hasOwnProperty.call(base.fields, name)
  ) {
    return gap(base.gap ?? `Unsupported field assignment ${target}`, [base, value]);
  }
  function containsReceiver(v: Value): boolean {
    return !!v.fields && (v.fields === base.fields || Object.values(v.fields).some(containsReceiver));
  }
  if (containsReceiver(value)) return gap(`Cyclic assignment ${target}`, [base, value]);

  const updated = { ...base.fields, [name]: value };
  const replacements = new Map<Record<string, Value>, Record<string, Value>>([[base.fields, updated]]);
  function rewrite(v: Value): Value {
    if (!v.fields) return v;
    let fields = replacements.get(v.fields);
    if (!fields) {
      fields = v.fields;
      for (const [key, child] of Object.entries(v.fields)) {
        const next = rewrite(child);
        if (next !== child) fields = { ...fields, [key]: next };
      }
      replacements.set(v.fields, fields);
    }
    return fields === v.fields ? v : { ...v, fields, deps: dependencies([v, ...Object.values(fields)]) };
  }
  for (const [key, binding] of env) env.set(key, rewrite(binding));
  return value;
}

function quotient(op: string): string {
  // d and n are let-bound below. SMT div floors for positive divisors.
  if (op === '//' || op === '%') return '(ite (< d 0) (div (- n) (- d)) (div n d))';
  return '(let ((q (div (ite (< n 0) (- n) n) (ite (< d 0) (- d) d)))) (ite (= (< n 0) (< d 0)) q (- q)))';
}

function binary(e: Expr, a: Value, b: Value, hooks: Hooks): Value {
  const args = [a, b];
  const { op } = e;
  if (a.gap || b.gap) return gap(a.gap ?? b.gap!, args);
  if (a.term && b.term && a.sort && a.sort === b.sort) {
    if (op === '==' || op === '!=')
      return scalar('Bool', `(${op === '==' ? '=' : 'distinct'} ${a.term} ${b.term})`, args);
    if (a.sort === 'Int') {
      if (['<', '<=', '>', '>='].includes(op)) return scalar('Bool', `(${op} ${a.term} ${b.term})`, args);
      if (['+', '-', '*'].includes(op)) return scalar('Int', `(${op} ${a.term} ${b.term})`, args);
      if (['//', '%', 'truncdiv', 'truncmod', '/'].includes(op)) {
        hooks.division?.(e, b, hooks.when ?? []);
        if (op === '/') return gap('Float64 division result', args);
        const q = quotient(op);
        const result = op === '%' || op === 'truncmod' ? `(- n (* d ${q}))` : q;
        return scalar('Int', `(let ((n ${a.term}) (d ${b.term})) ${result})`, args);
      }
    }
  }
  return gap(`Unsupported operands for ${op}`, args);
}

function recordExpr(e: Expr, evaluate: (expr: Expr) => Value): Value {
  const update = e.op === 'update';
  const base = update && e.args.length ? evaluate(e.args[0]) : undefined;
  if (update && (!base?.fields || base.gap))
    return gap(base?.gap ?? 'Unsupported record update', base ? [base] : []);
  const fields: Record<string, Value> = Object.assign(Object.create(null), base?.fields);
  const sources = base ? [base] : [];
  for (const init of e.args.slice(update ? 1 : 0)) {
    if (init.op !== 'fieldInit' || typeof init.value !== 'string' || init.args.length !== 1)
      return gap('Unsupported field initializer', sources);
    const item = evaluate(init.args[0]);
    sources.push(item);
    if (base?.fields && !Object.prototype.hasOwnProperty.call(base.fields, init.value)) {
      return gap(`Unknown field in record update: ${init.value}`, sources);
    }
    fields[init.value] = item;
  }
  const failed = sources.find((source) => source.gap);
  if (failed) return gap(failed.gap!, sources);
  const mutable =
    typeof e.value === 'boolean' ? e.value : base?.type?.kind === 'Record' ? base.type.mutable : true;
  const type: Type = {
    kind: 'Record',
    mutable,
    fields: Object.fromEntries(Object.entries(fields).map(([key, v]) => [key, v.type ?? { kind: 'Unknown' }])),
  };
  return { fields, type, deps: dependencies(sources) };
}

export function evalExpr(e: Expr, env: Map<string, Value>, old: Map<string, Value>, hooks: Hooks = {}): Value {
  const evaluate = (expr: Expr) => evalExpr(expr, env, old, hooks);
  const guarded = (expr: Expr, condition: string) =>
    evalExpr(expr, env, old, { ...hooks, when: [...(hooks.when ?? []), condition] });
  const { op, args, value } = e;
  switch (op) {
    case 'var':
      return typeof value === 'string' ? readPath(env, value) : gap('Missing variable name');
    case 'int':
      return integer(String(value));
    case 'bool':
      return typeof value === 'boolean' ? literal(value) : gap('Invalid boolean literal');
    case 'str':
      return typeof value === 'string' ? literal(value) : gap('Invalid string literal');
    case 'unsupported':
      return gap(String(value ?? 'Unsupported expression'));
    case 'field':
      return args.length === 1 && typeof value === 'string'
        ? field(evaluate(args[0]), value)
        : gap('Invalid field selector');
    case 'old':
      return args.length === 1 ? evalExpr(args[0], old, old, hooks) : gap('Invalid entry snapshot expression');
    case 'record':
    case 'update':
      return recordExpr(e, evaluate);
    case 'call': {
      const values = args.map(evaluate);
      const unsupported = values.find((arg) => arg.gap);
      if (unsupported?.gap) return gap(unsupported.gap, values);
      const result = hooks.call?.(e, values, hooks.when ?? []) ?? gap(`Unsupported call ${value}`);
      return depend(result, values);
    }
    case 'not':
    case 'neg': {
      if (args.length !== 1) return gap(`Invalid ${op} expression`);
      const operand = evaluate(args[0]);
      if (operand.gap) return operand;
      const sort = op === 'not' ? 'Bool' : 'Int';
      return operand.sort === sort && operand.term
        ? scalar(sort, `(${op === 'not' ? 'not' : '-'} ${operand.term})`, [operand])
        : gap(`Unsupported operand for ${op}`, [operand]);
    }
    case 'and':
    case 'or': {
      if (!args.length) return gap(`Missing operands for ${op}`);
      const values: Value[] = [];
      const when = [...(hooks.when ?? [])];
      const stop = op === 'and' ? 'false' : 'true';
      for (const arg of args) {
        const item = evalExpr(arg, env, old, { ...hooks, when: [...when] });
        values.push(item);
        if (item.gap || item.sort !== 'Bool' || !item.term)
          return gap(item.gap ?? `Non-boolean ${op} operand`, values);
        if (item.term === stop) return scalar('Bool', stop, values);
        if (item.term !== 'true' && item.term !== 'false')
          when.push(op === 'and' ? item.term : `(not ${item.term})`);
      }
      return values.length === 1
        ? values[0]
        : scalar('Bool', `(${op} ${values.map((item) => item.term).join(' ')})`, values);
    }
    case 'ite': {
      if (args.length !== 3) return gap('Invalid conditional expression');
      const guard = evaluate(args[0]);
      if (guard.gap || guard.sort !== 'Bool' || !guard.term)
        return gap(guard.gap ?? 'Non-boolean condition', [guard]);
      if (guard.term === 'true' || guard.term === 'false')
        return depend(evaluate(args[guard.term === 'true' ? 1 : 2]), [guard]);
      const yes = guarded(args[1], guard.term);
      const no = guarded(args[2], `(not ${guard.term})`);
      const sources = [guard, yes, no];
      if (yes.gap || no.gap || !yes.term || !no.term || !yes.sort || yes.sort !== no.sort)
        return gap(yes.gap ?? no.gap ?? 'Unsupported conditional branches', sources);
      return scalar(yes.sort, `(ite ${guard.term} ${yes.term} ${no.term})`, sources);
    }
    default:
      return args.length === 2
        ? binary(e, evaluate(args[0]), evaluate(args[1]), hooks)
        : gap(`Unsupported expression ${op}`);
  }
}
