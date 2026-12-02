import { dependencies, gap, literal, scalar } from './scalars.js';
import type { Value } from './values.js';

export const splitDefinitions = `(define-fun-rec vv_split_tail ((s String) (sep String) (skip Int)) String
  (ite (<= skip 0) s (let ((i (str.indexof s sep 0)))
    (ite (< i 0) "" (vv_split_tail (str.substr s (+ i (str.len sep)) (str.len s)) sep (- skip 1))))))
(define-fun vv_split_item ((s String) (sep String) (i Int)) String
  (let ((tail (vv_split_tail s sep i))) (let ((end (str.indexof tail sep 0)))
    (ite (< end 0) tail (str.substr tail 0 end)))))`;

export function splitSequence(text: Value, separator: string, python: boolean): Value {
  const sep = literal(separator);
  // Expose the lower bound without asking Z3 to prove the recursive count nonnegative by induction.
  const count = separator ? `(let ((n (vv_separator_count ${text.term} ${sep.term}))) (+ 1 (ite (< n 0) 0 n)))` : `(str.len ${text.term})`;
  return {
    type: { kind: 'Seq', items: [{ kind: 'String' }], pythonList: python },
    plain: true,
    deps: text.deps,
    splitSource: { text, separator },
    sequenceLength: scalar('Int', count, [text]),
  };
}

// The receiver is a freshly built dense sequence. Its entries are determined by the source string.
export function splitItem(base: Value, position: string): Value {
  const { text, separator } = base.splitSource!;
  const i = base.sequenceOffset ? `(+ ${position} ${base.sequenceOffset})` : position;
  return scalar(
    'String',
    separator ? `(vv_split_item ${text.term} ${literal(separator).term} ${i})` : `(str.at ${text.term} ${i})`,
    [base],
  );
}

export function splitIndex(base: Value, index: Value, python: boolean) {
  const length = base.sequenceLength!.term!;
  const missing: Value = { type: { kind: 'Undefined' }, deps: dependencies([base, index]) };
  if (python && (index.sort === 'Float64' || index.sort === 'String' || index.type?.kind === 'Null'))
    return [{ condition: 'true', value: missing, error: 'TypeError' }];
  let i = index.term,
    integral = 'true';
  if (!i) return;
  if (python && index.sort === 'Bool') i = `(ite ${i} 1 0)`;
  else if (!python && index.sort === 'Float64') {
    if (typeof index.constant === 'number') {
      if (!Number.isSafeInteger(index.constant) || index.constant < 0)
        return [{ condition: 'true', value: missing }];
      i = String(index.constant);
    } else {
      const real = `(fp.to_real ${i})`;
      integral = `(and (not (fp.isNaN ${i})) (not (fp.isInfinite ${i})) (is_int ${real}))`;
      i = `(to_int ${real})`;
    }
  } else if (index.sort !== 'Int') return;
  if (python && !/^\d+$/.test(i)) i = `(ite (< ${i} 0) (+ ${length} ${i}) ${i})`;
  // Every nonempty literal separator yields at least one part, even for an empty input.
  if (i === '0' && !base.sequenceOffset && base.splitSource!.separator && !base.splitSource!.trimmed)
    return [{ condition: 'true', value: splitItem(base, i) }];
  const inside = `(and ${integral} (<= 0 ${i}) (< ${i} ${length}))`;
  return [
    { condition: inside, value: splitItem(base, i) },
    { condition: `(not ${inside})`, value: missing, error: python ? 'IndexError' : undefined },
  ];
}

export function rejoinSplit(base: Value, separator: Value): Value {
  const split = base.splitSource!;
  if (split.trimmed || split.separator !== separator.constant)
    return gap('Joining split pieces with a changed separator or end boundary needs a string transduction', [
      base,
      separator,
    ]);
  if (!base.sequenceOffset) return split.text;
  return scalar(
    'String',
    split.separator
      ? `(vv_split_tail ${split.text.term} ${separator.term} ${base.sequenceOffset})`
      : `(str.substr ${split.text.term} ${base.sequenceOffset} (str.len ${split.text.term}))`,
    [base, separator],
  );
}
