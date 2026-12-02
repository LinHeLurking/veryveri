import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { analyze, proved, pairedCoverage } from './helpers/analysis.mjs';

test('the interval validator rejects sparse pairs; restoring every yields a replayable hole', async () => {
  const source = readFileSync('src/config.ts', 'utf8');
  const body = source.slice(source.indexOf('/**'), source.indexOf('export function loadConfig'));
  const good = await analyze(body);
  proved(good('interval'));
  assert.ok(
    good('interval').some(
      (r) =>
        r.applicability === 'normal return on legal inputs' &&
        r.assumptions.some((s) => s.includes('Float64, Float64')),
    ),
  );
  const old = body.replace(
    /!Number\.isSafeInteger\(value\[0\]\)\s*\|\|\s*!Number\.isSafeInteger\(value\[1\]\)/,
    '!value.every(Number.isSafeInteger)',
  );
  const bad = await analyze(old);
  const witness = bad('interval').find((r) =>
    r.counterexample?.inputs.value.every((v) => v?.type === 'hole'),
  );
  assert.ok(witness);
  const sparse = Array(2);
  assert.equal(sparse.every(Number.isSafeInteger), true);
  assert.equal(Number.isSafeInteger(sparse[0]), false);
});
test('a captured Set breaks a recursion cycle; removing the write reaches the depth limit', async () => {
  const source = `
/** @contract
 * ensure result === x
 */
function visit(x:string){
  const seen=new Set<string>();
  function walk(k:string):string {
    if(seen.has(k)) return k;
    seen.add(k);
    return walk(k);
  }
  return walk(x);
}`;
  proved((await analyze(source))('visit'));
  const broken = await analyze(source.replace('seen.add(k);', ''), 'case.ts', { maxDepth: 4 });
  assert.ok(broken('visit').some((r) => r.coverage_gaps.some((g) => g.includes('depth exhausted'))));
});
test('a subprocess timeout can reach the caller and a nonpositive TLC timeout settles without a process', async () => {
  const of = await analyze(
    `import {spawnSync} from 'node:child_process';
/** @contract
 * ensure result !== 'timeout'
 */
function invoke(file:string){
  const p=spawnSync(file,[],{encoding:'utf8',timeout:100});
  if(p.error && p.error.code==='ETIMEDOUT') return 'timeout';
  return 'other';
}`,
  );
  assert.ok(
    of('invoke').some(
      (r) =>
        r.counterexample?.result === 'timeout' &&
        Object.values(r.counterexample.environment ?? {}).includes('ETIMEDOUT') &&
        r.assumptions.some((s) => s.includes('spawnSync')),
    ),
  );
  const file = readFileSync('src/machine/tlc.ts', 'utf8');
  const rows = (await analyze(file))('runTlc');
  assert.ok(
    rows.some((r) => r.policy_result === 'satisfied' && r.applicability === 'normal return on legal inputs'),
  );
  assert.ok(rows.some((r) => r.policy_result === 'unknown'));
});
test('paired coverage and counterexamples in ts', () => pairedCoverage('ts'));

test('distinct strings in an array of unknown length', async () => {
  const source = `/** @contract
 * ensure (result === 0) === (xs.length === 0)
 * ensure result <= xs.length
 */
function count(xs: string[]) { return new Set(xs).size; }`;
  proved((await analyze(source))('count'));
  const mutant = await analyze(source.replace('result <= xs.length', 'result === xs.length'));
  const witness = mutant('count').find(r => r.counterexample)?.counterexample;
  assert.equal(witness.result, new Set(witness.inputs.xs).size);
  assert.ok(witness.result < witness.inputs.xs.length);
});

test('compiler node predicates preserve the catch-all branch and honor shadowed imports', async () => {
  const source = `import * as compiler from 'typescript';
/** @contract
 * ensure result === (node.kind === compiler.SyntaxKind.InterfaceDeclaration)
 */
function definition(node:compiler.Node) { return compiler.isInterfaceDeclaration(node); }
/** @contract
 * ensure result === false
 */
function wrong(node:compiler.Node) { return node.kind === compiler.SyntaxKind.ThisKeyword; }
/** @contract
 * ensure result === 15
 */
function local(compiler:{ScriptTarget:{ES2022:number}}) { return compiler.ScriptTarget.ES2022; }`;
  const rows = await analyze(source);
  proved(rows('definition'));
  const witness = rows('wrong').find(r => r.policy_result === 'violated')?.counterexample;
  assert.equal(witness?.result, true);
  assert.equal(witness?.inputs.node.kind, ts.SyntaxKind.ThisKeyword);
  assert.ok(rows('local').some(r => r.policy_result === 'violated'));
});
