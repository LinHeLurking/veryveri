import { dependencies, gap, literal, scalar } from './scalars.js';
import type { Value } from './values.js';

export const splitDefinitions = `(define-fun-rec vv_split_tail ((s String) (sep String) (skip Int)) String
  (ite (<= skip 0) s (let ((i (str.indexof s sep 0)))
    (ite (< i 0) "" (vv_split_tail (str.substr s (+ i (str.len sep)) (str.len s)) sep (- skip 1))))))
(define-fun vv_split_item ((s String) (sep String) (i Int)) String
  (let ((tail (vv_split_tail s sep i))) (let ((end (str.indexof tail sep 0)))
    (ite (< end 0) tail (str.substr tail 0 end)))))
(define-fun-rec vv_split_join ((s String) (sep String) (between String) (n Int)) String
  (ite (<= n 0) ""
    (ite (= sep "")
      (ite (or (<= (str.len s) 1) (= n 1)) (str.at s 0)
        (str.++ (str.at s 0) between (vv_split_join (str.substr s 1 (str.len s)) sep between (- n 1))))
      (let ((i (str.indexof s sep 0)))
        (ite (< i 0) s (ite (= n 1) (str.substr s 0 i)
          (str.++ (str.substr s 0 i) between
            (vv_split_join (str.substr s (+ i (str.len sep)) (str.len s)) sep between (- n 1)))))))))
(define-fun vv_split_range ((s String) (sep String) (start Int) (n Int)) String
  (vv_split_join (ite (= sep "") (str.substr s start (str.len s)) (vv_split_tail s sep start)) sep sep n))
(define-fun vv_split_remove_interior ((s String) (sep String) (start Int) (n Int) (i Int)) String
  (str.++ (vv_split_range s sep start i) sep (vv_split_range s sep (+ start i 1) (- n i 1))))`;

export function splitSequence(text: Value, separator: string, python: boolean): Value {
  const sep = literal(separator);
  // Expose the lower bound without asking Z3 to prove the recursive count nonnegative by induction.
  const count = separator
    ? `(let ((n (vv_separator_count ${text.term} ${sep.term}))) (+ 1 (ite (< n 0) 0 n)))`
    : `(str.len ${text.term})`;
  return {
    type: { kind: 'Seq', items: [{ kind: 'String' }], pythonList: python },
    plain: true,
    arrayIdentity: [],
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
  if (python && index.sort==='Int' && i==='(- 1)' && base.splitSource!.separator &&
      !base.sequenceOffset && !base.splitSource!.trimmed)
    return [{condition:'true',value:splitItem(base,`(- ${length} 1)`)}];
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
  if (separator.sort !== 'String')
    return gap('Joining split pieces needs a string separator', [base, separator]);
  const original = literal(split.separator).term!;
  const tail = !base.sequenceOffset
    ? split.text.term!
    : split.separator
      ? `(vv_split_tail ${split.text.term} ${original} ${base.sequenceOffset})`
      : `(str.substr ${split.text.term} ${base.sequenceOffset} (str.len ${split.text.term}))`;
  if (!split.trimmed && split.separator === separator.constant)
    return scalar('String', tail, [base, separator]);
  const pieces = split.trimmed ? base.sequenceLength!.term! : `(+ 1 (str.len ${tail}))`;
  return scalar('String', `(vv_split_join ${tail} ${original} ${separator.term} ${pieces})`, [
    base,
    separator,
  ]);
}
