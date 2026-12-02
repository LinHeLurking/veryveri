import type { Expr, Fn, Type } from '../ir.js';

export type Sort = 'Int' | 'Bool' | 'String' | 'Float64';
export interface Value {
  term?: string;
  hole?: boolean;
  plain?: boolean;
  constant?: string | number | boolean;
  sort?: Sort;
  fields?: Record<string, Value>;
  deps: string[];
  items?: Value[];
  sequenceLength?: Value;
  alternatives?: { condition: string; value: Value }[];
  entries?: { key: Value; value: Value; deleted?: boolean }[];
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

export function floating(n: number): Value {
  const bytes = new DataView(new ArrayBuffer(8));
  bytes.setFloat64(0, n);
  return {
    ...scalar('Float64', `((_ to_fp 11 53) #x${bytes.getBigUint64(0).toString(16).padStart(16, '0')})`),
    constant: n,
  };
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
  for (const character of value.split('')) {
    const code = character.codePointAt(0)!;
    if (character === '"') text += '""';
    else if (character === '\\' || code < 32 || code > 126) text += `\\u{${code.toString(16)}}`;
    else text += character;
  }
  return { ...scalar('String', `${text}"`), constant: value };
}

export class Terms {
  readonly declarations = new Map<string, Sort>();
  readonly domain: string[] = [];
  readonly inputs: Record<string, string> = Object.create(null);
  readonly initial = new Map<string, Value>();

  private language: Fn['language'];
  constructor(fn: Fn, types = new Map<string, Type>()) {
    this.language = fn.language;
    for (const param of fn.params)
      this.initial.set(param.name, this.allocate(types.get(param.name) ?? param.type, param.name, true));
  }

  fresh(type: Type, label: string): Value {
    return this.allocate(type, label, false);
  }

  private allocate(type: Type, label: string, input: boolean): Value {
    if (
      type.kind === 'Option' &&
      type.items.every((t) => ['Literal', 'Int', 'Bool', 'Float64', 'String'].includes(t.kind))
    ) {
      const types: Type[] = [...type.items, ...(type.absent ?? ['Null']).map((kind) => ({ kind }))];
      const tag = this.allocate({ kind: 'Int' }, label + '.#tag', input);
      this.domain.push(`(<= 0 ${tag.term})`, `(< ${tag.term} ${types.length})`);
      return {
        type,
        deps: [],
        alternatives: types.map((t, i) => ({
          condition: `(= ${tag.term} ${i})`,
          value: this.allocate(t, label + '.#' + i, input),
        })),
      };
    }
    if (type.kind === 'Hole') return { type: { kind: 'Undefined' }, hole: true, deps: [] };
    if (type.kind === 'RuntimeTag' || type.kind === 'NonNumber') return { type, deps: [] };
    if (type.kind === 'Null' || type.kind === 'Undefined') return { type, deps: [] };
    if (type.kind === 'Seq' && type.length !== undefined && (type.elements || type.items.length === 1))
      return {
        type,
        deps: [],
        items: Array.from({ length: type.length }, (_, i) =>
          this.allocate(type.elements?.[i] ?? type.items[0], `${label}[${i}]`, input),
        ),
      };
    if (type.kind === 'Seq') {
      const length = this.allocate({ kind: 'Int' }, label + '.length', input);
      this.domain.push(`(<= 0 ${length.term})`);
      if (this.language === 'typescript') this.domain.push(`(<= ${length.term} 4294967295)`);
      return { type, sequenceLength: length, deps: [] };
    }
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
      (sort !== 'Int' && sort !== 'Bool' && sort !== 'String' && sort !== 'Float64') ||
      members.some((member) => member.sort !== sort)
    ) {
      return { ...gap(`Unsupported type ${type.kind} at ${label}`), type };
    }
    const term = `v${this.declarations.size}_${label.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    this.declarations.set(term, sort);
    if (sort === 'String') this.domain.push(`(str.in_re ${term} (re.* (re.range "\\u{0}" "\\u{ffff}")))`);
    if (input) this.inputs[label] = term;
    if (members.length) {
      const choices = members.map((member) => `(= ${term} ${member.term})`);
      this.domain.push(choices.length === 1 ? choices[0] : `(or ${choices.join(' ')})`);
    }
    return {
      term,
      sort,
      type,
      deps: [],
      constant: type.kind === 'Literal' && type.values.length === 1 ? type.values[0] : undefined,
    };
  }
}

function field(base: Value, name: string): Value {
  if (base.gap) return base;
  if (name === 'kind' && base.type?.kind === 'Record' && typeof base.type.syntaxKind === 'number')
    return floating(base.type.syntaxKind);
  if (name === 'size' && base.entries) {
    const present = base.entries.map((entry, i) =>
      entry.deleted
        ? literal(false)
        : fold(
            'and',
            base.entries!.slice(i + 1).map((next) => {
              const equal = sameKey(entry.key, next.key);
              return equal.term ? scalar('Bool', `(not ${equal.term})`, [equal]) : equal;
            }),
          ),
    );
    const failed = present.find((x) => x.gap);
    if (failed) return failed;
    if (!present.length) return floating(0);
    const size = '(+ ' + present.map((x) => `(ite ${x.term} 1 0)`).join(' ') + ')';
    return scalar('Float64', `((_ to_fp 11 53) RNE (to_real ${size}))`, [base]);
  }
  if (name === 'length' && base.sequenceLength)
    return scalar('Float64', `((_ to_fp 11 53) RNE (to_real ${base.sequenceLength.term}))`, [base]);
  if (name === 'length' && base.items) return floating(base.items.length);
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
    return (
      v.fields === base.fields ||
      [...Object.values(v.fields ?? {}), ...(v.items ?? []), ...(v.entries ?? []).map((e) => e.value)].some(
        containsReceiver,
      )
    );
  }
  if (containsReceiver(value)) return gap(`Cyclic assignment ${target}`, [base, value]);

  const updated = { ...base.fields, [name]: value };
  const replacements = new Map<Record<string, Value>, Record<string, Value>>([[base.fields, updated]]);
  const rewrittenMaps = new Map<NonNullable<Value['entries']>, NonNullable<Value['entries']>>();
  function rewrite(v: Value): Value {
    if (v.entries) {
      const prior = rewrittenMaps.get(v.entries);
      if (prior) return { ...v, entries: prior };
      const entries = v.entries.map((entry) => ({ ...entry, value: rewrite(entry.value) }));
      if (!entries.some((entry, i) => entry.value !== v.entries![i].value)) return v;
      rewrittenMaps.set(v.entries, entries);
      return { ...v, entries };
    }
    if (v.items) {
      const items = v.items.map(rewrite);
      return items.some((item, i) => item !== v.items![i]) ? { ...v, items } : v;
    }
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
  if (a.alternatives || b.alternatives) {
    const choices = (a.alternatives ?? b.alternatives)!;
    if (!['==', '!='].includes(op)) return gap('Operation requires narrowing the optional value', args);
    const cases = choices.map((choice) => {
      const pred = a.alternatives ? binary(e, choice.value, b, hooks) : binary(e, a, choice.value, hooks);
      return pred.term ? `(and ${choice.condition} ${pred.term})` : undefined;
    });
    return cases.every(Boolean)
      ? scalar('Bool', '(or ' + cases.join(' ') + ')', args)
      : gap('Unmodeled optional comparison', args);
  }
  if (a.term && b.term && a.sort && a.sort === b.sort) {
    if ((op === '==' || op === '!=') && a.constant !== undefined && b.constant !== undefined)
      return scalar('Bool', String((a.constant === b.constant) === (op === '==')), args);
    if (a.sort === 'Float64') {
      const relation: Record<string, string> = {
        '==': 'fp.eq',
        '!=': 'fp.eq',
        '<': 'fp.lt',
        '<=': 'fp.leq',
        '>': 'fp.gt',
        '>=': 'fp.geq',
      };
      if (relation[op]) {
        const comparison = `(${relation[op]} ${a.term} ${b.term})`;
        return scalar('Bool', op === '!=' ? `(not ${comparison})` : comparison, args);
      }
      const arithmetic: Record<string, string> = {
        '+': 'fp.add',
        '-': 'fp.sub',
        '*': 'fp.mul',
        jsdiv: 'fp.div',
      };
      if (arithmetic[op]) return scalar('Float64', `(${arithmetic[op]} RNE ${a.term} ${b.term})`, args);
      return gap(`Unsupported Float64 operation ${op}`, args);
    }
    if (op === '+' && a.sort === 'String') return scalar('String', `(str.++ ${a.term} ${b.term})`, args);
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
  if (
    e.loc.file.endsWith('.ts') &&
    ['<', '>', '<=', '>='].includes(op) &&
    [a, b].every((v) => v.type?.kind === 'Undefined' || v.sort === 'Float64') &&
    [a, b].some((v) => v.type?.kind === 'Undefined')
  )
    return literal(false);
  if (a.type?.kind === 'NonNumber' || b.type?.kind === 'NonNumber')
    return gap('Non-numeric value needs a finer runtime tag');
  if (
    ['==', '!='].includes(op) &&
    (a.type?.kind === 'Null' ||
      a.type?.kind === 'Undefined' ||
      b.type?.kind === 'Null' ||
      b.type?.kind === 'Undefined')
  )
    return scalar('Bool', String((a.type?.kind === b.type?.kind) === (op === '==')), args);
  return gap(`Unsupported operands for ${op}`, args);
}

export function truth(v: Value, python: boolean): Value {
  if (v.gap || v.sort === 'Bool') return v;
  if (v.sort === 'String') return scalar('Bool', `(distinct ${v.term} "")`, [v]);
  if (v.sort === 'Int') return scalar('Bool', `(distinct ${v.term} 0)`, [v]);
  if (v.sort === 'Float64')
    return scalar(
      'Bool',
      python ? `(not (fp.isZero ${v.term}))` : `(not (or (fp.isZero ${v.term}) (fp.isNaN ${v.term})))`,
      [v],
    );
  if (['Null', 'Undefined'].includes(v.type?.kind ?? '')) return literal(false);
  if (!python && (v.fields || v.items || v.entries || v.sequenceLength || v.type?.kind === 'RuntimeTag'))
    return literal(true);
  if (python && v.items) return literal(v.items.length !== 0);
  return gap('Unmodeled truth value', [v]);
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
    fields: Object.fromEntries(
      Object.entries(fields).map(([key, v]) => [key, v.type ?? { kind: 'Unknown' }]),
    ),
  };
  return { fields, type, plain: e.op === 'record' || base?.plain, deps: dependencies(sources) };
}

/** Partition numeric reads, keeping the out-of-range case and Python's negative aliases. */
export function indexCases(
  base: Value,
  index: Value,
  python: boolean,
): { condition: string; value: Value; error?: string }[] | undefined {
  if (
    !base.items ||
    !index.term ||
    (python ? index.sort !== 'Int' : index.sort !== 'Float64' && index.sort !== 'Int')
  )
    return;
  const items = base.items;
  const match = (n: number) =>
    index.sort === 'Float64'
      ? `(fp.eq ${index.term} ${floating(n).term})`
      : `(= ${index.term} ${integer(String(n)).term})`;
  const cases = items.map((v, i) => ({
    condition: python ? `(or ${match(i)} ${match(i - items.length)})` : match(i),
    value: depend({ ...v, hole: false }, [base, index]),
  }));
  const outside = cases.length ? '(not (or ' + cases.map((c) => c.condition).join(' ') + '))' : 'true';
  return [
    ...cases,
    {
      condition: outside,
      value: { type: { kind: 'Undefined' }, deps: dependencies([base, index]) },
      error: python ? 'IndexError' : undefined,
    },
  ];
}

export function evalExpr(
  e: Expr,
  env: Map<string, Value>,
  old: Map<string, Value>,
  hooks: Hooks = {},
): Value {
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
    case 'field': {
      if (args.length !== 1 || typeof value !== 'string') return gap('Invalid field selector');
      const base = evaluate(args[0]);
      if (e.loc.file.endsWith('.py') && base.type?.kind === 'Seq')
        return gap('Unsupported Python sequence attribute ' + value);
      return field(base, value);
    }
    case 'old':
      return args.length === 1
        ? evalExpr(args[0], old, old, hooks)
        : gap('Invalid entry snapshot expression');
    case 'fromIterable': {
      const sequence = evaluate(args[0]);
      if (!sequence.items) return gap(sequence.gap ?? 'Collection constructor requires a finite sequence');
      const entries = [];
      for (const item of sequence.items) {
        const key = e.type?.kind === 'Set' ? item : item.items?.[0];
        const value = e.type?.kind === 'Set' ? item : item.items?.[1];
        if (!key?.sort || !value || !(value.sort || value.fields)) return gap('Unmodeled collection entry');
        entries.push({ key, value });
      }
      return { type: e.type, entries, deps: sequence.deps };
    }
    case 'emptyMap':
    case 'emptySet':
      return { type: e.type, entries: [], deps: [] };
    case 'float':
      return floating(Number(value));
    case 'null':
      return { type: { kind: 'Null' }, deps: [] };
    case 'hole':
      return { type: { kind: 'Undefined' }, hole: true, deps: [] };
    case 'undefined':
      return { type: { kind: 'Undefined' }, deps: [] };
    case 'sequence': {
      const items = args.map(evaluate);
      return (
        items.find((x) => x.gap) ?? {
          type: e.type ?? { kind: 'Seq', items: [] },
          items,
          deps: dependencies(items),
        }
      );
    }
    case 'template': {
      const parts = args.map(evaluate);
      if (!parts.length) return literal('');
      if (parts.length === 1 && parts[0].sort === 'String') return parts[0];
      return (
        parts.find((x) => x.gap) ??
        (parts.every((x) => x.sort === 'String' && x.term)
          ? scalar('String', `(str.++ ${parts.map((x) => x.term).join(' ')})`, parts)
          : gap('Unmodeled template conversion', parts))
      );
    }
    case 'index': {
      const base = evaluate(args[0]);
      if (base.gap) return base;
      const n = args[1];
      const index = ['int', 'float'].includes(n.op)
        ? Number(n.value)
        : n.op === 'neg' && ['int', 'float'].includes(n.args[0]?.op)
          ? -Number(n.args[0].value)
          : NaN;
      if (e.value === 'python' && (n.op === 'float' || (n.op === 'neg' && n.args[0]?.op === 'float')))
        return gap('Python list index requires an integer');
      if (base.items && Number.isSafeInteger(index)) {
        const i = e.value === 'python' && index < 0 ? base.items.length + index : index;
        if (i >= 0 && i < base.items.length) return depend({ ...base.items[i], hole: false }, [base]);
        return e.value === 'python'
          ? gap('Python sequence index outside modeled range')
          : { type: { kind: 'Undefined' }, deps: base.deps };
      }
      if (e.value === 'python' && base.fields)
        return gap('Python record subscription requires an item protocol');
      if (base.fields && n.op === 'str') return field(base, String(n.value));
      return gap('Index needs a known sequence shape and index or record key');
    }
    case 'coalesce': {
      const x = evaluate(args[0]);
      if (x.alternatives || x.type?.kind === 'NonNumber')
        return gap('Nullish operand needs runtime narrowing');
      if (x.gap || !x.type) return x.gap ? x : gap('Unknown nullish operand');
      return ['Null', 'Undefined'].includes(x.type.kind) ? evaluate(args[1]) : x;
    }
    case 'tsKind': {
      const node = evaluate(args[0]);
      const kind = node.type?.kind === 'Record' ? node.type.syntaxKind : undefined;
      // The catch-all can exclude only the tests used to partition this parameter.
      if (
        kind === 'other' &&
        node.type?.kind === 'Record' &&
        String(value)
          .split(',')
          .every((k) => node.type?.kind === 'Record' && node.type.excludedKinds?.includes(Number(k)))
      )
        return literal(false);
      if (kind === undefined || kind === 'other') return gap('Compiler node kind needs refinement');
      return literal(String(value).split(',').includes(String(kind)));
    }
    case 'astIs': {
      const v = evaluate(args[0]);
      return v.type?.kind === 'Record' && v.type.astClass
        ? literal(v.type.astClass === value)
        : gap(v.gap ?? 'Python AST shape unavailable');
    }
    case 'errorMessage': {
      const text = evaluate(args[0]);
      return text.sort === 'String'
        ? text
        : gap(text.gap ?? 'Error message requires a modeled string conversion');
    }
    case 'safeInteger': {
      const x = evaluate(args[0]);
      if (x.gap) return x;
      if (x.alternatives) return gap('Optional numeric value needs runtime narrowing');
      if (x.sort !== 'Float64') return literal(false);
      return scalar(
        'Bool',
        `(and (fp.leq (fp.abs ${x.term}) ${floating(Number.MAX_SAFE_INTEGER).term}) (fp.eq ${x.term} (fp.roundToIntegral RTZ ${x.term})))`,
        [x],
      );
    }
    case 'typeof':
    case 'isArray':
    case 'pyIs': {
      const x = evaluate(args[0]);
      if (x.gap) return x;
      const tag =
        x.type?.kind === 'RuntimeTag'
          ? x.type.tag
          : x.sort === 'Int'
            ? 'bigint'
            : x.sort === 'Float64'
              ? 'number'
              : x.sort === 'Bool'
                ? 'boolean'
                : x.sort === 'String'
                  ? 'string'
                  : x.type?.kind === 'Undefined'
                    ? 'undefined'
                    : x.type && ['Null', 'Map', 'Set', 'Seq', 'Record'].includes(x.type.kind)
                      ? 'object'
                      : undefined;
      if (!tag) return gap('Unknown runtime type');
      if (op === 'typeof') return depend(literal(tag), [x]);
      if (op === 'pyIs' && value === 'list' && x.type?.kind === 'Seq' && !x.type.pythonList)
        return gap('Sequence annotation does not determine the Python runtime class');
      if (op === 'isArray') return scalar('Bool', String(x.type?.kind === 'Seq'), [x]);
      const yes =
        value === 'int'
          ? tag === 'bigint' || tag === 'boolean'
          : value === 'list'
            ? x.type?.kind === 'Seq'
            : value === 'bool'
              ? tag === 'boolean'
              : value === 'float'
                ? tag === 'number'
                : value === 'str' && tag === 'string';
      return scalar('Bool', String(yes), [x]);
    }
    case 'optionalField': {
      const base = evaluate(args[0]);
      return !base.gap && ['Null', 'Undefined'].includes(base.type?.kind ?? '')
        ? { type: { kind: 'Undefined' }, deps: base.deps }
        : field(base, String(value));
    }
    case 'method':
      return collectionMethod(e, env, old, hooks);
    case 'len': {
      const x = evaluate(args[0]);
      return (
        x.sequenceLength ??
        (x.items ? integer(String(x.items.length)) : gap(x.gap ?? 'Unknown sequence length'))
      );
    }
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
      const raw = evaluate(args[0]);
      const operand = op === 'not' ? truth(raw, e.loc.file.endsWith('.py')) : raw;
      if (op === 'not' && ['false', 'true'].includes(operand.term ?? ''))
        return literal(operand.term === 'false');
      if (operand.gap) return operand;
      if (op === 'neg' && operand.sort === 'Float64')
        return scalar('Float64', `(fp.neg ${operand.term})`, [operand]);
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
      const guard = truth(evaluate(args[0]), e.loc.file.endsWith('.py'));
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

function collectionMethod(e: Expr, env: Map<string, Value>, old: Map<string, Value>, hooks: Hooks): Value {
  const [receiver, ...params] = e.args;
  const base = evalExpr(receiver, env, old, hooks);
  if (base.gap) return base;
  const name = String(e.value);
  if (['map', 'filter', 'every', 'some'].includes(name)) {
    const lambda = params[0];
    if (!base.items || params.length !== 1 || lambda.op !== 'lambda')
      return gap(`Unsupported receiver or callback for ${name}`);
    const results: Value[] = [];
    for (const item of base.items) {
      if (item.hole) {
        if (name === 'map') results.push(item);
        continue;
      }
      const local = new Map(env).set(String(lambda.value), item);
      let partial = false;
      const result = evalExpr(lambda.args[0], local, old, {
        division: () => {
          partial = true;
        },
      });
      if (partial) return gap('Callback arithmetic requires a definedness proof'); // Only pure callback expressions are admissible.
      if (result.gap || (name !== 'map' && result.sort !== 'Bool'))
        return gap(result.gap ?? 'Unsupported callback truth value');
      if (name === 'filter') {
        if (!['true', 'false'].includes(result.term!))
          return gap('Filter requires a resolved predicate for each element');
        if (result.term === 'true') results.push(item);
      } else results.push(result);
      if ((name === 'some' && result.term === 'true') || (name === 'every' && result.term === 'false')) break;
    }
    if (name === 'filter' || name === 'map')
      return { type: e.type, items: results, deps: dependencies([base, ...results]) };
    return fold(name === 'some' ? 'or' : 'and', results);
  }
  const actual = params.map((x) => evalExpr(x, env, old, hooks));
  const failed = actual.find((x) => x.gap);
  if (failed) return failed;
  if (name === 'join' && base.items && actual.length <= 1) {
    const sep = actual[0] ?? literal(',');
    if (sep.sort !== 'String' || !sep.term || base.items.some((x) => x.sort !== 'String' || !x.term))
      return gap('join requires string elements and separator');
    const terms = base.items.flatMap((x, i) => (i ? [sep.term, x.term] : [x.term]));
    return terms.length
      ? scalar('String', terms.length === 1 ? terms[0]! : `(str.++ ${terms.join(' ')})`, [base, sep])
      : literal('');
  }
  if (name === 'includes' && base.sort === 'String' && actual.length === 1 && actual[0].sort === 'String')
    return scalar('Bool', `(str.contains ${base.term} ${actual[0].term})`, [base, ...actual]);
  if (name === 'includes' && base.items && actual.length === 1)
    return fold(
      'or',
      base.items.map((item) => sameKey(item, actual[0])),
    );
  if (base.entries && actual.length === 1 && ['get', 'has'].includes(name)) {
    const matches = base.entries.map((entry) => sameKey(entry.key, actual[0]));
    if (name === 'has') {
      let found = 'false';
      for (const [i, match] of matches.entries()) {
        if (!match.term) return match;
        const present = String(!base.entries[i].deleted);
        found =
          match.term === 'false'
            ? found
            : match.term === 'true'
              ? present
              : `(ite ${match.term} ${present} ${found})`;
      }
      return scalar('Bool', found, [base, ...actual]);
    }
    let result: Value = { type: { kind: 'Undefined' }, deps: [] };
    for (const [i, match] of matches.entries()) {
      if (match.term === 'false') continue;
      if (match.term === 'true')
        result = base.entries[i].deleted ? { type: { kind: 'Undefined' }, deps: [] } : base.entries[i].value;
      else if (
        !base.entries[i].deleted &&
        !match.gap &&
        result.term &&
        result.sort &&
        result.sort === base.entries[i].value.sort
      )
        result = scalar(result.sort, `(ite ${match.term} ${base.entries[i].value.term} ${result.term})`, [
          match,
          result,
          base.entries[i].value,
        ]);
      else result = gap(match.gap ?? 'Map lookup may be missing for this key');
    }
    return depend(result, [base, ...actual]);
  }
  return gap(`Unsupported ${name} receiver, arguments or collection shape`);
}

export function sameKey(a: Value, b: Value): Value {
  if (a.gap || b.gap) return gap(a.gap ?? b.gap!);
  if (!a.sort || !b.sort) return gap('Collection key needs scalar identity');
  if (a.sort !== b.sort) return literal(false);
  if (a.term === b.term) return literal(true);
  if (a.sort === 'String' && a.constant !== undefined && b.constant !== undefined)
    return literal(a.constant === b.constant);
  if (a.sort === 'Float64')
    return scalar(
      'Bool',
      `(or (fp.eq ${a.term} ${b.term}) (and (fp.isNaN ${a.term}) (fp.isNaN ${b.term})))`,
      [a, b],
    );
  return scalar('Bool', `(= ${a.term} ${b.term})`, [a, b]);
}

function fold(op: 'and' | 'or', values: Value[]): Value {
  const failed = values.find((x) => x.gap || !x.term);
  if (failed) return gap(failed.gap ?? 'Unmodeled boolean operand', values);
  if (!values.length) return literal(op === 'and');
  if (values.some((v) => v.term === (op === 'and' ? 'false' : 'true'))) return literal(op === 'or');
  return scalar(
    'Bool',
    values.length === 1 ? values[0].term! : `(${op} ${values.map((x) => x.term).join(' ')})`,
    values,
  );
}

// Write through all local aliases. A nested reference would require a heap model.
export function updateCollection(
  env: Map<string, Value>,
  base: Value,
  key: Value,
  value: Value,
  deleted = false,
): Value {
  if (!base.entries || key.gap || !key.sort || value.gap || !(value.sort || value.fields))
    return gap('Collection mutation requires a local collection and a scalar key and supported value');
  function embedded(v: Value): boolean {
    return [
      ...Object.values(v.fields ?? {}),
      ...(v.items ?? []),
      ...(v.entries ?? []).map((e) => e.value),
    ].some((child) => child.entries === base.entries || embedded(child));
  }
  if (embedded(value) || [...env.values()].some(embedded))
    return gap('Collection is reachable through a nested alias');
  const updated = {
    ...base,
    entries: [...base.entries, { key, value, deleted }],
    deps: dependencies([base, key, value]),
  };
  for (const [name, v] of env) if (v.entries === base.entries) env.set(name, updated);
  return updated;
}
