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
