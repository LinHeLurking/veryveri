import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { analyze, proved } from './helpers/analysis.mjs';
import { integerDivisionTerm } from '../dist/function/division.js';
import { parseOutput } from '../dist/function/solver.js';

const z3 = process.env.VERYVERI_Z3 || fileURLToPath(new URL('../.venv/bin/z3', import.meta.url));
const production = readFileSync(new URL('../src/function/division.ts', import.meta.url), 'utf8');

function run(query) {
  return execFileSync(z3, ['-in','-smt2'], { input:query, encoding:'utf8', timeout:10000 }).trim();
}

// This specification uses only multiplication, addition, order and sign.
// For each nonzero divisor these laws uniquely characterize the quotient and remainder.
function laws(emit, mode, numeratorSign, divisorSign) {
  const floor = mode === 'python';
  const q = emit(floor ? '//' : 'truncdiv', 'numerator','divisor');
  const r = emit(floor ? '%' : 'truncmod', 'numerator','divisor');
  return `(declare-const numerator Int)
(declare-const divisor Int)
(assert (${numeratorSign ? '>=' : '<'} numerator 0))
(assert (${divisorSign ? '>' : '<'} divisor 0))
(define-fun quotient () Int ${q})
(define-fun remainder () Int ${r})
(define-fun magnitude ((x Int)) Int (ite (< x 0) (- x) x))
(assert (not (and (= numerator (+ (* divisor quotient) remainder))
                  (< (magnitude remainder) (magnitude divisor))
                  (or (= remainder 0) (= (< remainder 0) (< ${floor ? 'divisor' : 'numerator'} 0))))))
(check-sat)\n`;
}

for (const mode of ['python','typescript']) {
  test(mode+' integer division satisfies reconstruction, magnitude, sign and zero rejection', async () => {
    const ext = mode === 'python' ? 'py' : 'ts';
    const file = 'examples/functions/division.'+ext;
    const rows = await analyze(readFileSync(file,'utf8'),file);
    proved(rows('divide','entry_satisfiability'));
    proved(rows('divide','rejection'));
    proved(rows('divide','division_domain'));
    const normal = rows('divide');
    proved(normal);
    assert.equal(new Set(normal.map(r => r.predicate)).size,3);
    for (const predicate of new Set(normal.map(r => r.predicate)))
      assert.ok(normal.some(r => r.predicate === predicate && r.applicability === 'normal return on legal inputs' && r.effective_level==='proved'));
    for (const n of [true,false]) for (const d of [true,false])
      assert.equal(run(laws(integerDivisionTerm,mode,n,d)),'unsat');
  });
}

function changed(before, after) {
  assert.equal(production.split(before).length,2);
  const code = ts.transpileModule(production.replace(before,after), {
    compilerOptions:{ module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022 },
  }).outputText;
  return vm.runInNewContext(code+'\nexports.integerDivisionTerm', {exports:{}});
}

function bigint(value) {
  return Array.isArray(value) ? -BigInt(value[1]) : BigInt(value);
}

test('changing rounding, remainder, or operand order yields concrete disagreements in the target languages', () => {
  for (const [mode, emit] of [
    ['python',changed("op === '//' || op === '%'",'false')],
    ['typescript',changed("op === '//' || op === '%'",'true')],
    ['typescript',changed('(- n (* d ${quotient}))','(+ n (* d ${quotient}))')],
    ['python',changed('(n ${numerator}) (d ${divisor})','(n ${divisor}) (d ${numerator})')],
  ]) {
    const program = laws(emit,mode,false,true);
    assert.equal(run(program),'sat');
    const [, values] = parseOutput(run(program+'(get-value (numerator divisor quotient remainder))\n'));
    const {numerator:n, divisor:d, quotient:q, remainder:r} = Object.fromEntries(values.map(([k,v])=>[k,bigint(v)]));
    const expected = mode === 'typescript' ? [n/d, n%d] :
      JSON.parse(execFileSync('python3',['-I','-c',
        'import json,sys;n,d=map(int,sys.argv[1:]);print(json.dumps(list(map(str,divmod(n,d)))))',
        n.toString(),d.toString()],{encoding:'utf8'})).map(BigInt);
    assert.notDeepEqual([q,r], expected);
  }
});
