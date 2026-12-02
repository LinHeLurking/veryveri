import type { Type } from '../ir.js';
import type { Value } from './values.js';
import { gap, literal, scalar } from './scalars.js';

// Count nonoverlapping separator occurrences. The suffix strictly shrinks for a nonempty separator.
export const separatorCountDefinition = `(define-fun-rec vv_separator_count ((s String) (sep String)) Int
  (let ((first (str.indexof s sep 0)))
    (ite (or (= sep "") (< first 0)) 0
      (+ 1 (vv_separator_count (str.substr s (+ first (str.len sep)) (str.len s)) sep)))))`;

type Slot = {
  position: string;
  name: string;
  value: Value;
  present?: Value;
  record?: Value;
};

export interface SequenceLookup {
  slots: Slot[];
  ordinary: () => Value;
  slot: (position: string) => Slot;
  distinctObserved: () => boolean;
  joined?: { separator: string; tail: Value };
  joinedTail: (separator: string, length: string) => Value;
}

export function sequenceLookup(
  element: Type,
  name: string,
  python: boolean,
  allocate: (type: Type, name: string) => Value,
  constrain: (fact: string) => void,
  distinctObserved: () => boolean,
): SequenceLookup {
  const slots: Slot[] = [];
  let ordinary: Value | undefined;
  function slot(position: string): Slot {
    const prior = slots.find((s) => s.position === position);
    if (prior) return prior;
    const key = /^\d+$/.test(position) ? name + '[' + position + ']' : name + '.#item' + slots.length;
    const index = allocate({ kind: 'Int' }, key + '.#position');
    constrain(`(= ${index.term} ${position})`);
    let value: Value;
    if (element.kind === 'Union' && element.items.length > 0 && element.items.length <= 8) {
      const tag = allocate({ kind: 'Int' }, key + '.#tag');
      constrain(`(<= 0 ${tag.term} ${element.items.length - 1})`);
      value = {
        type: element,
        deps: [],
        alternatives: element.items.map((variant, i) => ({
          condition: `(= ${tag.term} ${i})`,
          value: allocate(variant, key + '.#' + i),
        })),
      };
    } else value = allocate(element, key);
    const mark = (v: Value) => {
      for (const variant of v.alternatives ?? []) mark(variant.value);
      if (v.fields || v.items || v.sequenceLength || v.entries) {
        v.borrowedElement = true;
        for (const field of Object.values(v.fields ?? {})) mark(field);
        for (const item of v.items ?? []) mark(item);
      }
    };
    mark(value);
    const entry: Slot = {
      position,
      name: key,
      value,
      present: python ? undefined : allocate({ kind: 'Bool' }, key + '.#present'),
      record: element.kind === 'Record' ? allocate({ kind: 'Bool' }, key + '.#ordinaryRecord') : undefined,
    };
    slots.push(entry);
    return entry;
  }
  const lookup: SequenceLookup = {
    slots,
    ordinary: () => (ordinary ??= allocate({ kind: 'Bool' }, name + '.#ordinarySequence')),
    slot,
    distinctObserved,
    joinedTail(separator, length) {
      if (lookup.joined)
        return lookup.joined.separator === separator
          ? lookup.joined.tail
          : gap('Joining the same symbolic sequence with different separators needs a shared element model');
      const tail = allocate({ kind: 'String' }, name + '.#joinedTail');
      // A string can be split into exactly n pieces iff it contains at least n-1 nonoverlapping separators.
      // Empty separators admit any tail string for any positive number of pieces.
      if (separator)
        constrain(
          `(=> (> ${length} 2) (>= (vv_separator_count ${tail.term} ${literal(separator).term}) (- ${length} 2)))`,
        );
      lookup.joined = { separator, tail };
      return tail;
    },
  };
  return lookup;
}

export function joinSequence(base: Value, separator: Value): Value {
  const lookup = base.sequenceLookup,
    length = base.sequenceLength?.term;
  if (
    !lookup ||
    !length ||
    typeof separator.constant !== 'string' ||
    base.sequenceOffset ||
    base.type?.kind !== 'Seq' ||
    base.type.items[0]?.kind !== 'String'
  )
    return gap(
      'Symbolic sequence join needs string elements, a constant separator and the original sequence',
      [base, separator],
    );
  if (lookup.distinctObserved() || lookup.slots.some((s) => s.position !== '0'))
    return gap('Joining after tail index or distinct-count observations needs a shared element model', [
      base,
    ]);
  const head = lookup.slot('0');
  const first = head.present ? `(ite ${head.present.term} ${head.value.term} "")` : head.value.term!;
  const tail = lookup.joinedTail(separator.constant, length);
  if (tail.gap) return tail;
  return scalar(
    'String',
    `(ite (= ${length} 0) "" (ite (= ${length} 1) ${first} (str.++ ${first} ${separator.term} ${tail.term})))`,
    [base, separator],
  );
}

type IndexOutcome = { condition: string; value: Value; error?: string };

export function readSequence(base: Value, index: Value, python: boolean): IndexOutcome[] | undefined {
  const lookup = base.sequenceLookup,
    length = base.sequenceLength?.term;
  if (!lookup || !length) return;
  const deps = [...new Set([...base.deps, ...index.deps])];
  const missing: Value = { type: { kind: 'Undefined' }, deps };
  const blocked = (reason: string): Value => ({ gap: reason, deps });
  if (lookup.distinctObserved())
    return [
      {
        condition: 'true',
        value: blocked('Joint distinct-count and indexed sequence observations need a cardinality model'),
      },
    ];
  let raw: string | undefined,
    integral = 'true';
  if (python && (index.sort === 'Float64' || index.sort === 'String' || index.type?.kind === 'Null')) {
    const ordinary = lookup.ordinary().term!;
    return [
      { condition: ordinary, value: missing, error: 'TypeError' },
      {
        condition: `(not ${ordinary})`,
        value: blocked('Sequence access may invoke a custom Python indexing method'),
      },
    ];
  }
  if (!index.term) return;
  if (python && index.sort === 'Int') raw = index.term;
  else if (python && index.sort === 'Bool') raw = `(ite ${index.term} 1 0)`;
  else if (!python && (index.sort === 'Int' || index.integerLength?.term))
    raw = index.integerLength?.term ?? index.term;
  else if (!python && index.sort === 'Float64') {
    if (typeof index.constant === 'number') {
      const n = index.constant;
      if (Number.isSafeInteger(n)) raw = n < 0 ? `(- ${-n})` : String(n);
      else {
        raw = '0';
        integral = 'false';
      }
    } else {
      const real = `(fp.to_real ${index.term})`;
      integral = `(and (not (fp.isNaN ${index.term})) (not (fp.isInfinite ${index.term})) (is_int ${real}))`;
      raw = `(to_int ${real})`;
    }
  } else return;
  const negative = /^\(- (\d+)\)$/.exec(raw);
  let position =
    python && !/^\d+$/.test(raw)
      ? negative
        ? `(- ${length} ${negative[1]})`
        : `(ite (< ${raw} 0) (+ ${length} ${raw}) ${raw})`
      : raw;
  const ordinary = lookup.ordinary().term!;
  const outcomes: IndexOutcome[] = [
    {
      condition: `(not ${ordinary})`,
      value: blocked(
        python
          ? 'Sequence access may invoke a custom Python indexing method'
          : 'Array access may invoke a getter, a proxy trap or an inherited or custom property',
      ),
    },
  ];
  const inside =
    integral === 'false' || (!python && negative)
      ? 'false'
      : /^\d+$/.test(position)
        ? `(< ${position} ${length})`
        : `(and ${integral} (<= 0 ${position}) (< ${position} ${length}))`;
  outcomes.push({
    condition: inside === 'false' ? ordinary : `(and ${ordinary} (not ${inside}))`,
    value: missing,
    error: python ? 'IndexError' : undefined,
  });
  if (inside === 'false') return outcomes;
  if (base.sequenceOffset)
    position = /^\d+$/.test(position)
      ? String(Number(position) + base.sequenceOffset)
      : `(+ ${position} ${base.sequenceOffset})`;
  if (lookup.joined && position !== '0') {
    outcomes.push({
      condition: `(and ${ordinary} ${inside})`,
      value: blocked('Reading a joined symbolic tail needs a shared element model'),
    });
    return outcomes;
  }
  if (lookup.slots.length >= 16 && !lookup.slots.some((s) => s.position === position)) {
    outcomes.push({
      condition: `(and ${ordinary} ${inside})`,
      value: blocked('Sequence observation budget exhausted'),
    });
    return outcomes;
  }
  // Reserve slot zero first for record callbacks that materialize a singleton input.
  if (base.singleRecord && !lookup.slots.length) lookup.slot('0');
  lookup.slot(position);
  const conditions = [ordinary, inside];
  for (const slot of lookup.slots) {
    const exact = slot.position === position;
    if (!exact && /^\d+$/.test(slot.position) && /^\d+$/.test(position)) continue;
    const match = `(= ${slot.position} ${position})`;
    const selected = exact ? [...conditions] : [...conditions, match];
    if (slot.present) {
      outcomes.push({
        condition: `(and ${[...selected, `(not ${slot.present.term})`].join(' ')})`,
        value: missing,
      });
      selected.push(slot.present.term!);
    }
    if (slot.record) {
      outcomes.push({
        condition: `(and ${[...selected, `(not ${slot.record.term})`].join(' ')})`,
        value: blocked('Indexed record may use getters, proxy traps or a custom record layout'),
      });
      selected.push(slot.record.term!);
    }
    if (slot.value.alternatives?.length && slot.value.type?.kind === 'Union') {
      for (const variant of slot.value.alternatives) {
        const v = variant.value.fields
          ? blocked('Indexed union record needs a verified data layout')
          : variant.value;
        outcomes.push({
          condition: `(and ${selected.join(' ')} ${variant.condition})`,
          value: { ...v, deps: [...new Set([...deps, ...v.deps])] },
        });
      }
    } else
      outcomes.push({
        condition: `(and ${selected.join(' ')})`,
        value: { ...slot.value, deps: [...new Set([...deps, ...slot.value.deps])] },
      });
    if (exact) break;
    conditions.push(`(not ${match})`);
  }
  return outcomes;
}

export function replaySequence(
  seq: Value,
  name: string,
  values: Record<string, unknown>,
  read: (value: Value, name: string) => unknown,
): unknown {
  const length = values[name + '.length'],
    lookup = seq.sequenceLookup!;
  const natural = (n: unknown): bigint | undefined => {
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) return BigInt(n);
    if (typeof n === 'string' && /^\d+$/.test(n)) return BigInt(n);
    return undefined;
  };
  const size = natural(length);
  if (size === undefined) return;
  const cells = new Map<string, unknown>();
  for (const slot of lookup.slots) {
    const index = natural(values[slot.name + '.#position']);
    if (index === undefined || index >= size || cells.has(String(index))) continue;
    cells.set(
      String(index),
      values[slot.name + '.#present'] === false ? { type: 'hole' } : read(slot.value, slot.name),
    );
  }
  const tail = values[name + '.#joinedTail'];
  if (lookup.joined && typeof tail === 'string' && size > 1n) {
    const separator = lookup.joined.separator;
    if (!separator) cells.set('1', tail);
    else {
      let start = 0,
        i = 1n;
      while (i < size - 1n) {
        const next = tail.indexOf(separator, start);
        if (next < 0) throw Error('Joined sequence witness has insufficient separators');
        if (start !== next) cells.set(String(i), tail.slice(start, next));
        start = next + separator.length;
        i++;
      }
      if (start < tail.length) cells.set(String(i), tail.slice(start));
    }
  }
  const element = seq.type?.kind === 'Seq' ? seq.type.items[0] : undefined;
  const defaults = (t: Type | undefined): unknown => {
    if (!t) return { type: 'unobserved' };
    if (t.kind === 'Record')
      return Object.fromEntries(Object.entries(t.fields).map(([k, f]) => [k, defaults(f)]));
    if (t.kind === 'Seq') return [];
    if (t.kind === 'Literal') return t.values[0];
    if (t.kind === 'Int' || t.kind === 'Float64') return 0;
    if (t.kind === 'String') return '';
    if (t.kind === 'Bool') return false;
    if (t.kind === 'Null') return null;
    if (t.kind === 'Undefined') return { type: 'undefined' };
    return { type: 'unobserved' };
  };
  if (size > 128n) return { length, entries: Object.fromEntries(cells), fill: defaults(element) };
  return Array.from({ length: Number(size) }, (_, i) =>
    cells.has(String(i)) ? cells.get(String(i)) : defaults(element),
  );
}
