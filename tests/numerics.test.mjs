import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evalExpr } from '../dist/function/values.js';

const loc = { file: 'arithmetic', line: 1, column: 1, endLine: 1, endColumn: 2 };
const integer = (value) => ({ op: 'int', value: String(value), args: [], loc });

test('SMT division and remainder agree with Python and JavaScript across signs', () => {
  const pairs = [];
  for (let n = -5; n <= 5; n++) {
    for (let d = -4; d <= 4; d++) if (d !== 0) pairs.push([n, d]);
  }
  const python = JSON.parse(
    execFileSync(
      'python3',
      ['-I', '-c', 'import sys,json; print(json.dumps([(n//d, n%d) for n,d in json.load(sys.stdin)]))'],
      { input: JSON.stringify(pairs), encoding: 'utf8' },
    ),
  );
  const mismatches = [];
  for (const [i, [n, d]] of pairs.entries()) {
    const expected = [...python[i], BigInt(n) / BigInt(d), BigInt(n) % BigInt(d)];
    for (const [index, op] of ['//', '%', 'truncdiv', 'truncmod'].entries()) {
      const expr = { op, args: [integer(n), integer(d)], loc };
      const actual = evalExpr(expr, new Map(), new Map(), { language: index < 2 ? 'python' : 'typescript' });
      const oracle = evalExpr(integer(expected[index]), new Map(), new Map(), {
        language: index < 2 ? 'python' : 'typescript',
      });
      assert.equal(actual.sort, 'Int');
      mismatches.push(`(distinct ${actual.term} ${oracle.term})`);
    }
  }
  const bundled = fileURLToPath(new URL('../.venv/bin/z3', import.meta.url));
  const z3 = process.env.VERYVERI_Z3 || (existsSync(bundled) ? bundled : 'z3');
  const verdict = execFileSync(z3, ['-in', '-smt2'], {
    input: `(assert (or ${mismatches.join('\n')}))\n(check-sat)\n`,
    encoding: 'utf8',
  });
  assert.equal(verdict.trim(), 'unsat');
});

test('domain slicing follows a chain of cardinality constraints', async () => {
  const { Solver } = await import('../dist/function/solver.js');
  const loc = { file: 'case.ts', line: 1, column: 1, endLine: 1, endColumn: 2 };
  const ctx = { config: { timeoutMs: 2000 }, artifact: (name) => name };
  const solver = new Solver(ctx, { name: 'size' });
  const result = await solver.check(
    new Map([
      ['v0_n', 'Int'],
      ['v1_set', 'Int'],
      ['v2_copy', 'Int'],
    ]),
    ['(> v2_copy 2)'],
    {},
    loc,
    ['(<= v0_n 2)', '(<= v1_set v0_n)', '(= v2_copy v1_set)'],
  );
  assert.equal(result.status, 'unsat', result.reason);
});

test('concurrent solver queries isolate declarations, contradictions and output boundaries', async () => {
  const { Solver } = await import('../dist/function/solver.js');
  const loc = { file: 'isolated.ts', line: 1, column: 1, endLine: 1, endColumn: 2 };
  const solver = new Solver({ config: { timeoutMs: 2000 }, artifact: (name) => name }, { name: 'isolated' });
  const [integer, impossible, string] = await Promise.all([
    solver.check(new Map([['term', 'Int']]), ['(= term 7)'], { answer: 'term' }, loc),
    solver.check(new Map([['term', 'Bool']]), ['term', '(not term)'], {}, loc),
    solver.check(new Map([['term', 'String']]), ['(= term "sat (end)")'], { answer: 'term' }, loc),
  ]);
  assert.deepEqual(
    [integer.status, integer.values.answer, impossible.status, string.status, string.values.answer],
    ['sat', 7, 'unsat', 'sat', 'sat (end)'],
  );
});

test('sequence length truth uses integer zero in both languages', async () => {
  const { analyze, proved } = await import('./helpers/analysis.mjs');
  for (const [ext, source] of [
    [
      'ts',
      '/** @contract\n * ensure result === (xs.length !== 0)\n */\nfunction nonempty(xs: string[]) { return !!xs.length; }',
    ],
    [
      'py',
      'def nonempty(xs:list[str]):\n    """@contract\n    ensure result == (len(xs) != 0)\n    """\n    return bool(len(xs))',
    ],
  ]) {
    const rows = (await analyze(source, 'length.' + ext))('nonempty');
    proved(rows);
    const broken = (
      await analyze(
        source.replace(
          ext === 'ts' ? '!!xs.length' : 'bool(len(xs))',
          ext === 'ts' ? '!xs.length' : 'not bool(len(xs))',
        ),
        'length.' + ext,
      )
    )('nonempty');
    assert.ok(broken.some((row) => row.policy_result === 'violated' && row.counterexample));
  }
});

test('losing the solver before the delimiter leaves the next query independent', async () => {
  const { Z3Session } = await import('../dist/function/z3-session.js');
  const bundled = fileURLToPath(new URL('../.venv/bin/z3', import.meta.url));
  const session = new Z3Session(existsSync(bundled) ? bundled : 'z3');
  const [interrupted, recovered] = await Promise.all([
    session.run('(exit)\n', 1000),
    session.run('(assert false)\n(check-sat)\n', 1000),
  ]);
  assert.match(interrupted.error, /before the query delimiter|broken pipe|EPIPE/i);
  assert.equal(recovered.delimited, true);
  assert.equal(recovered.stdout.trim(), 'unsat');
});
