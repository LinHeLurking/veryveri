import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { processOutcomes } from '../dist/function/process.js';

const archive = JSON.parse(
  readFileSync(new URL('./fixtures/unknowns/process-arguments.json', import.meta.url)),
);
const python = readFileSync(new URL('./fixtures/unknowns/process-arguments.py', import.meta.url), 'utf8');
const cases = archive.examples;
const fields = { file: 'sort', argv: 'items', options: 'plain' };
const terms = {
  domain: [],
  fresh(type, name) {
    return { type, term: name, deps: [] };
  },
};

function observe(input) {
  const log = [];
  const file = { sort: 'String', deps: [] };
  const values = {
    file,
    argv: { items: [file], deps: [] },
    options: { plain: true, fields: { encoding: { sort: 'String', constant: 'utf8', deps: [] } }, deps: [] },
  };
  const args = new Array(input.length);
  for (const [index, label] of input.entries()) {
    if (label === 'hole') continue;
    if (label === 'throwing iterator') {
      args[Symbol.iterator] = function* () {
        log.push(['iterator', 'next']);
        throw new Error('iterator');
      };
    } else if (label.startsWith('custom-')) {
      args[index] = new Proxy(values[label.slice(7)], {
        get(_target, key) {
          log.push([label, key]);
          throw new Error(label);
        },
      });
    } else args[index] = values[label];
  }
  for (const [index, label] of input.entries()) {
    if (label !== 'throwing iterator') assert.equal(Object.hasOwn(args, index), label !== 'hole');
  }
  try {
    const result = processOutcomes(terms, args);
    return [Array.isArray(result) ? result.map((row) => row.name).join(',') : result, log];
  } catch (error) {
    if (error instanceof TypeError) {
      const key = /Cannot read properties of undefined \(reading '([^']+)'\)/.exec(error.message)?.[1];
      const name = Object.keys(fields).find((name) => fields[name] === key);
      if (name) return ['missing-' + name, log];
    }
    if (error.message === 'iterator' || error.message.startsWith('custom-')) return [error.message, log];
    throw error;
  }
}

test('archived process argument paths exercise the original validator and its Python counterpart', async (t) => {
  const pythonResults = JSON.parse(
    execFileSync('python3', ['-I', '-'], {
      encoding: 'utf8',
      input:
        python +
        `
import json
profiles=json.loads(${JSON.stringify(JSON.stringify(cases.map((c) => c.input)))})
print(json.dumps([observe(profile) for profile in profiles]))
`,
    }),
  );
  assert.equal(new Set(cases.map((c) => c.id)).size, 16);
  assert.equal(new Set(cases.map((c) => JSON.stringify(c.input))).size, 16);
  for (const [i, row] of cases.entries())
    await t.test(row.id, () => {
      const log =
        row.expected === 'iterator'
          ? [['iterator', 'next']]
          : row.expected.startsWith('custom-')
            ? [[row.expected, fields[row.expected.slice(7)]]]
            : [];
      const expected = [row.expected, log];
      assert.deepEqual(observe(row.input), expected);
      assert.deepEqual(pythonResults[i], expected);
    });
});

// Each interval ends at the first observable operation in the archived path.
// Local records encode its three slot states. The observer can run arbitrary
// code only after execution reaches an exotic field or the iterator itself.
function obligation(row, py) {
  const name = 'inspect_' + row.id.slice(6, 13);
  const expected = JSON.stringify(row.expected);
  const steps = Object.entries(fields);
  if (py) {
    const setup = row.input.map((label) => (label === 'hole' ? 'None' : JSON.stringify(label))).join(', ');
    const body =
      row.input[0] === 'throwing iterator'
        ? ["return observe('iterator.next')"]
        : [
            'args = [' + setup + ']',
            ...steps.flatMap(([slot, key], i) => [
              `if args[${i}] is None: return 'missing-${slot}'`,
              `if args[${i}] == 'custom-${slot}': return observe('${slot}.${key}')`,
            ]),
            "return 'exit,signal,system error,throw'",
          ];
    return `def ${name}(observe: Callable[[str],str]):\n    """\n    @contract\n    ensure result == ${expected}\n    """\n    ${body.join('\n    ')}`;
  }
  const setup = row.input.map((label) => (label === 'hole' ? 'undefined' : JSON.stringify(label))).join(', ');
  const body =
    row.input[0] === 'throwing iterator'
      ? ["return observe('iterator.next');"]
      : [
          'const args = [' + setup + '];',
          ...steps.flatMap(([slot, key], i) => [
            `if (args[${i}] === undefined) return 'missing-${slot}';`,
            `if (args[${i}] === 'custom-${slot}') return observe('${slot}.${key}');`,
          ]),
          "return 'exit,signal,system error,throw';",
        ];
  return `/** @contract\n * ensure result === ${expected}\n */\nfunction ${name}(observe:(field:string)=>string) {\n  ${body.join('\n  ')}\n}`;
}

for (const py of [false, true])
  test((py ? 'Python' : 'TypeScript') + ' proves each argument observation up to custom code', async (t) => {
    const { analyze, proved } = await import('./helpers/analysis.mjs');
    const source =
      (py ? 'from typing import Callable\n' : '') + cases.map((row) => obligation(row, py)).join('\n\n');
    const get = await analyze(source, py ? 'process_slots.py' : 'process_slots.ts');
    for (const row of cases)
      await t.test(row.id, () => {
        const results = get('inspect_' + row.id.slice(6, 13));
        if (row.expected !== 'iterator' && !row.expected.startsWith('custom-')) return proved(results);
        assert.ok(
          results.length &&
            results.every(
              (r) =>
                r.policy_result === 'unknown' &&
                r.counterexample === null &&
                r.coverage_gaps.length &&
                r.coverage_gaps.every((gap) => gap === 'OpaqueCall observe: no verified summary'),
            ),
          JSON.stringify(results.map((r) => r.coverage_gaps)),
        );
      });
  });
