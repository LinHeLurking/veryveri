import { dependencies, gap, literal, scalar } from './scalars.js';
import { rejoinSplit, splitItem } from './split.js';
import type { Value } from './values.js';

type Removal = { condition: string; value: Value; updated?: Value; error?: string; reconstruction?: string };
const and = (a: string, b: string) => (a === 'true' ? b : b === 'true' ? a : `(and ${a} ${b})`);
const integer = (term: string | undefined): bigint | undefined => {
  if (term && /^\d+$/.test(term)) return BigInt(term);
  if (term && /^\(- \d+\)$/.test(term)) return -BigInt(term.slice(3, -1));
};
export const sequenceIdentity = (v: Value) => v.arrayIdentity ?? v.items;

export function popSequence(
  base: Value,
  index: Value | undefined,
  python: boolean,
  maxSize: string | undefined,
  maxStates: number,
): Removal[] {
  const deps = dependencies(index ? [base, index] : [base]);
  const missing: Value = { type: { kind: 'Undefined' }, deps };
  const error = (kind: string, condition = 'true'): Removal => ({ condition, error: kind, value: missing });
  const blocked = (reason: string, condition = 'true'): Removal => ({
    condition,
    value: gap(reason, [base]),
  });
  if (!base.plain || base.borrowedElement || !sequenceIdentity(base) || (!base.items && !base.splitSource))
    return [blocked('Popping a caller-owned or custom sequence needs a writable array and alias model')];
  const n = base.items ? String(base.items.length) : base.sequenceLength!.term!;
  let raw = '(- 1)',
    fitted = 'true';
  const outcomes: Removal[] = [];
  if (index) {
    if (index.sort === 'Bool' && index.term) raw = `(ite ${index.term} 1 0)`;
    else if (index.sort === 'Int' && index.term) {
      raw = index.term;
      if (!maxSize || !/^\d+$/.test(maxSize))
        return [blocked('Python list.pop needs the target Py_ssize_t range')];
      const max = BigInt(maxSize),
        min = -max - 1n,
        k = integer(raw);
      if (k !== undefined && (k < min || k > max)) return [error('OverflowError')];
      if (k === undefined) {
        fitted = `(<= (- ${-min}) ${raw} ${max})`;
        outcomes.push(error('OverflowError', `(not ${fitted})`));
      }
    } else if (index.sort === 'Float64' || index.sort === 'String' || index.type?.kind === 'Null')
      return [error('TypeError')];
    else return [blocked('Python list.pop index may invoke a custom integer conversion')];
  }
  const k = integer(raw),
    size = base.items?.length;
  const position =
    k !== undefined ? (k < 0n ? `(- ${n} ${-k})` : String(k)) : `(ite (< ${raw} 0) (+ ${n} ${raw}) ${raw})`;
  const empty = (condition: string) =>
    python ? error('IndexError', condition) : { condition, value: missing };
  const take = (i: number, condition: string): Removal => {
    const items = base.items!,
      v = items[i];
    return {
      condition,
      value: v.hole ? missing : { ...v, deps: dependencies([base, v]) },
      updated: {
        ...base,
        items: [...items.slice(0, i), ...items.slice(i + 1)],
        arrayIdentity: sequenceIdentity(base),
        sequenceLength: undefined,
      },
    };
  };
  if (size !== undefined) {
    if (k !== undefined) {
      const at = k < 0n ? BigInt(size) + k : k;
      return at >= 0n && at < BigInt(size) ? [take(Number(at), 'true')] : [empty('true')];
    }
    if (size > Math.min(256, maxStates))
      return [...outcomes, blocked('Indexed pop exceeds the element case budget', fitted)];
    for (let i = 0; i < size; i++) outcomes.push(take(i, and(fitted, `(= ${position} ${i})`)));
    outcomes.push(empty(and(fitted, `(or (< ${position} 0) (>= ${position} ${n}))`)));
    return outcomes;
  }
  const last = k === -1n,
    first = k === 0n;
  const neverEmpty = !!base.splitSource!.separator && !base.splitSource!.trimmed && !base.sequenceOffset;
  const inside =
    last || first ? (neverEmpty ? 'true' : `(> ${n} 0)`) : `(and (<= 0 ${position}) (< ${position} ${n}))`;
  if (inside !== 'true') outcomes.push(empty(and(fitted, `(not ${inside})`)));
  const valid = and(fitted, inside);
  const edges = (front: boolean, condition: string): Removal => {
    const item = splitItem(base, front ? '0' : `(- ${n} 1)`);
    const updated = {
      ...base,
      sequenceOffset: (base.sequenceOffset ?? 0) + Number(front),
      splitSource: { ...base.splitSource!, trimmed: true },
      sequenceLength: scalar('Int', `(- ${n} 1)`, [base]),
    };
    const sep = literal(base.splitSource!.separator);
    const before = rejoinSplit(base, sep),
      after = rejoinSplit(updated, sep);
    const composed = front
      ? `(str.++ ${item.term} ${sep.term} ${after.term})`
      : `(str.++ ${after.term} ${sep.term} ${item.term})`;
    // Joining the removed edge and the remaining pieces exactly reconstructs this split view.
    return {
      condition,
      value: item,
      updated,
      reconstruction: `(= ${before.term} (ite (= ${n} 1) ${item.term} ${composed}))`,
    };
  };
  if (last || first) return [...outcomes, edges(first, valid)];
  const left = `(= ${position} 0)`,
    right = `(= ${position} (- ${n} 1))`;
  const split = base.splitSource!,
    sep = literal(split.separator);
  // Every nonfinal original part stops at its first separator. Removing an interior part leaves
  // the same stopping boundary on each retained part, including for self-overlapping separators.
  const text = scalar(
    'String',
    `(vv_split_remove_interior ${split.text.term} ${sep.term} ${base.sequenceOffset ?? 0} ${n} ${position})`,
    [base, index!],
  );
  return [
    ...outcomes,
    edges(true, and(valid, left)),
    edges(false, and(valid, `(and (not ${left}) ${right})`)),
    {
      condition: and(valid, `(and (not ${left}) (not ${right}))`),
      value: splitItem(base, position),
      updated: {
        ...base,
        sequenceOffset: 0,
        splitSource: { text, separator: split.separator },
        sequenceLength: scalar('Int', `(- ${n} 1)`, [base]),
      },
    },
  ];
}

// Each path owns its environment. Copy only containers referencing the shortened array so
// direct aliases, enclosing records and other untouched execution paths retain their identities.
export function rebindAfterPop(env: Map<string, Value>, base: Value, updated: Value): string | undefined {
  const identity = sequenceIdentity(base)!;
  const alias = (v: Value) => sequenceIdentity(v) === identity;
  const contains = (v: Value): boolean =>
    alias(v) ||
    [
      ...Object.values(v.fields ?? {}),
      ...(v.items ?? []),
      ...(v.entries ?? []).flatMap((e) => [e.key, e.value]),
      ...(v.alternatives ?? []).map((a) => a.value),
    ].some(contains);
  const seen = new WeakMap<Value, Value>();
  const fieldsCache = new WeakMap<Record<string, Value>, Record<string, Value>>();
  const entriesCache = new WeakMap<NonNullable<Value['entries']>, NonNullable<Value['entries']>>();
  let blocked = false;
  const rewrite = (v: Value): Value => {
    if (alias(v)) return updated;
    const prior = seen.get(v);
    if (prior) return prior;
    if (
      (v.viewOf && contains(v.viewOf)) ||
      v.iterableItems?.some(contains) ||
      (v.foldState && (contains(v.foldState.seed) || contains(v.foldState.template)))
    ) {
      blocked = true;
      return v;
    }
    let next = v;
    if (v.fields) {
      let fields = fieldsCache.get(v.fields);
      if (!fields) {
        const rows = Object.entries(v.fields).map(([k, x]) => [k, rewrite(x)] as const);
        fields = rows.some(([k, x]) => v.fields![k] !== x) ? Object.fromEntries(rows) : v.fields;
        fieldsCache.set(v.fields, fields);
      }
      if (fields !== v.fields) next = { ...next, fields };
    }
    if (v.entries) {
      let entries = entriesCache.get(v.entries);
      if (!entries) {
        const changed = v.entries.map((e) => {
          const key = rewrite(e.key),
            value = rewrite(e.value);
          return key === e.key && value === e.value ? e : { ...e, key, value };
        });
        entries = changed.some((x, i) => v.entries![i] !== x) ? changed : v.entries;
        entriesCache.set(v.entries, entries);
      }
      if (entries !== v.entries) next = { ...next, entries };
    }
    if (v.items) {
      const items = v.items.map(rewrite);
      if (items.some((x, i) => x !== v.items![i]))
        next = { ...next, items, arrayIdentity: sequenceIdentity(v) };
    }
    if (v.alternatives) {
      const alternatives = v.alternatives.map((a) => ({ ...a, value: rewrite(a.value) }));
      if (alternatives.some((a, i) => a.value !== v.alternatives![i].value)) next = { ...next, alternatives };
    }
    seen.set(v, next);
    return next;
  };
  const replacements = [...env].map(([k, v]) => [k, rewrite(v)] as const);
  if (blocked)
    return 'Removing an item while an iterator or a deferred capture observes the sequence needs heap tracking';
  for (const [k, v] of replacements) env.set(k, v);
}
