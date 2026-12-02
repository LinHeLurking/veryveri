import type { Expr, Fn } from '../ir.js';
import { rejoinSplit, splitItem } from './split.js';
import { depend, dependencies, literal, scalar } from './scalars.js';
import type { Value } from './values.js';

export interface FoldState {
  sequence: Value;
  seed: Value;
  template: Value;
  skip: number;
}
const constructorOps = new Set([
  'var',
  'str',
  'bool',
  'int',
  'num',
  'float',
  'null',
  'undefined',
  'record',
  'dict',
  'fieldInit',
  'sequence',
]);
const shape = (e: Expr): boolean => constructorOps.has(e.op) && e.args.every(shape);

const readOnlyOps = new Set([
  ...constructorOps,
  'field',
  'index',
  'template',
  '+',
  '-',
  '*',
  '==',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'ite',
  'and',
  'or',
  'not',
]);
export function readOnlyFoldExpression(e: Expr): boolean {
  return readOnlyOps.has(e.op) && e.args.every(readOnlyFoldExpression);
}

export function concatenateFold(
  sequence: Value,
  seed: Value,
  body: Expr,
  names: string[],
): Value | undefined {
  if (
    seed.sort !== 'String' ||
    body.op !== '+' ||
    body.args.length !== 2 ||
    !body.args.every((a, i) => a.op === 'var' && a.value === names[i])
  )
    return;
  const text = rejoinSplit(sequence, literal(''));
  return scalar('String', `(str.++ ${seed.term} ${text.term})`, [seed, text]);
}

// A constructor that stores the old accumulator once forms a finite tree. Its outer layer is the
// last element, and the subtree is the same fold over the prefix. No callback code runs here.
export function constructorFold(
  fn: Fn,
  sequence: Value,
  initial: Expr,
  seed: Value,
  body: Expr,
  names: string[],
  env: Map<string, Value>,
  evaluate: (e: Expr, env: Map<string, Value>) => Value,
): FoldState | undefined {
  if (
    !sequence.splitSource ||
    names.length !== 2 ||
    !shape(body) ||
    !shape(initial) ||
    !['record', 'dict', 'sequence'].includes(initial.op) ||
    initial.op !== body.op
  )
    return;
  // Captured records must keep the same contents while their deferred subtrees are observed.
  const safeExpr = (e: Expr): boolean =>
    (!(e.op === 'method') || ['split', 'pySplit', 'join', 'pyJoin'].includes(String(e.value))) &&
    ![
      'call',
      'invoke',
      'appendItems',
      'popSequence',
      'sortSequence',
      'pyDictAssign',
      'update',
      'await',
      'recordSpread',
      'dictSpread',
    ].includes(e.op) &&
    e.args.every(safeExpr);
  const safeStatements = (ss: Fn['body']): boolean =>
    ss.every(
      (s) =>
        ['assign', 'return', 'if', 'raise', 'pass'].includes(s.kind) &&
        !s.target?.includes('.') &&
        (!s.expr || safeExpr(s.expr)) &&
        safeStatements(s.body ?? []) &&
        safeStatements(s.otherwise ?? []),
    );
  if (!safeStatements(fn.body)) return;
  const count = (e: Expr, name: string): number =>
    Number(e.op === 'var' && e.value === name) + e.args.reduce((n, x) => n + count(x, name), 0);
  if (count(body, names[0]) !== 1) return;
  const frame = new Map(env);
  frame.set(names[0], { foldSlot: 'previous', deps: [] });
  frame.set(names[1], { foldSlot: 'item', deps: [] });
  const template = evaluate(body, frame);
  if (template.gap || template.type?.kind !== seed.type?.kind) return;
  return { sequence, seed, template, skip: 0 };
}

function instantiate(v: Value, previous: Value, item: Value): Value {
  if (v.foldSlot) return v.foldSlot === 'previous' ? previous : item;
  if (v.fields) {
    const entries = Object.entries(v.fields).map(
      ([key, x]) => [key, instantiate(x, previous, item)] as const,
    );
    return entries.some(([k, x]) => x !== v.fields![k]) ? { ...v, fields: Object.fromEntries(entries) } : v;
  }
  if (v.items) {
    const items = v.items.map((x) => instantiate(x, previous, item));
    return items.some((x, i) => x !== v.items![i]) ? { ...v, items } : v;
  }
  if (v.entries) {
    const entries = v.entries.map((x) => ({ ...x, value: instantiate(x.value, previous, item) }));
    return entries.some((x, i) => x.value !== v.entries![i].value) ? { ...v, entries } : v;
  }
  return v;
}

export function unfold(state: FoldState): { condition: string; value: Value }[] {
  const { sequence, seed, template, skip } = state;
  const n = sequence.sequenceLength!.term!;
  const next: Value = {
    type: seed.type,
    foldState: { ...state, skip: skip + 1 },
    deps: dependencies([sequence, seed, template]),
  };
  const item = splitItem(sequence, `(- ${n} ${skip + 1})`);
  const empty = `(<= ${n} ${skip})`;
  return [
    { condition: empty, value: seed },
    { condition: `(not ${empty})`, value: depend(instantiate(template, next, item), [sequence, seed]) },
  ];
}

export function replayFold(
  state: FoldState,
  key: string,
  values: Record<string, unknown>,
  read: (v: Value, key: string) => unknown,
): unknown {
  const text = values[key + '.#source.#splitText'];
  if (typeof text !== 'string') return;
  const { sequence, template } = state,
    start = sequence.sequenceOffset ?? 0;
  const length = Math.max(0, Number(values[key + '.#source.length']) - state.skip);
  const seed = read(state.seed, key + '.#seed');
  const varying = new Set<Value>();
  const visit = (v: Value): boolean => {
    const children = [
      ...Object.values(v.fields ?? {}),
      ...(v.items ?? []),
      ...(v.entries ?? []).map((x) => x.value),
    ];
    if (children.map(visit).includes(true) || v.foldSlot) varying.add(v);
    return varying.has(v);
  };
  visit(template);
  const replace = (v: Value, path: string, previous: unknown, item: unknown): unknown => {
    if (!varying.has(v)) return read(v, path);
    if (v.foldSlot) return v.foldSlot === 'previous' ? previous : item;
    if (v.fields)
      return Object.fromEntries(
        Object.entries(v.fields).map(([k, x]) => [k, replace(x, path + '.' + k, previous, item)]),
      );
    if (v.items) return v.items.map((x, i) => replace(x, path + '[' + i + ']', previous, item));
    if (
      v.entries &&
      v.type?.kind === 'Map' &&
      v.entries.every((x) => typeof x.key.constant === 'string' && !x.deleted)
    )
      return Object.fromEntries(
        v.entries.map((x, i) => [x.key.constant, replace(x.value, path + '.#entry' + i, previous, item)]),
      );
    return read(v, path);
  };
  if (length > 128) {
    const slots: { path: (string | number)[]; source: 'previous' | 'item' }[] = [];
    const walk = (v: Value, path: (string | number)[]) => {
      if (v.foldSlot) slots.push({ path, source: v.foldSlot });
      else if (v.fields) Object.entries(v.fields).forEach(([k, x]) => walk(x, [...path, k]));
      else if (v.items) v.items.forEach((x, i) => walk(x, [...path, i]));
      else if (v.entries) v.entries.forEach((x) => walk(x.value, [...path, String(x.key.constant)]));
    };
    walk(template, []);
    return {
      fold: {
        input: text,
        separator: sequence.splitSource!.separator,
        start,
        length,
        seed,
        template: replace(template, key + '.#template', null, null),
        slots,
      },
    };
  }
  const parts = text.split(sequence.splitSource!.separator);
  let result = seed;
  for (let i = 0; i < length; i++) result = replace(template, key + '.#template', result, parts[start + i]);
  return result;
}
