import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defaults } from '../../dist/config.js';
import { finalizeEvidence } from '../../dist/evidence/index.js';
import { extract } from '../../dist/frontends/index.js';
import { analyzeFunctions } from '../../dist/function/index.js';

export async function analyze(source, file = 'case.ts', options = {}) {
  const sources = new Map([[file, source]]);
  const config = { ...defaults, ...options };
  const ctx = { sources, config, artifact: (name) => name };
  const rows = finalizeEvidence(await analyzeFunctions(extract([file], sources), ctx), config);
  return (name, judgment = 'normal_postcondition') =>
    rows.filter((r) => r.symbol === file + '::' + name && r.judgment === judgment);
}
export function proved(rows) {
  assert.ok(
    rows.length && rows.every((r) => r.completion && r.policy_result === 'satisfied'),
    JSON.stringify(rows.map((r) => [r.predicate, r.coverage_gaps, r.counterexample])),
  );
}

export async function pairedCoverage(ext) {
  const file = 'coverage.' + ext;
  const source = readFileSync('tests/fixtures/analysis/' + file, 'utf8');
  const of = await analyze(source, file);
  for (const name of ['hasText', 'isText', 'omitted', 'supplied', 'keys', 'closure', 'emptyTruth', 'forward']) proved(of(name));
  if (ext === 'ts') for (const name of ['defaultOnUndefined', 'sparseKeys', 'defaultObject']) proved(of(name));
  assert.ok(
    of('wrote').some((r) => r.coverage_gaps.some((g) => g.includes('caller-owned closure argument'))),
  );
  if (ext === 'ts') {
    const results = of('oneKey');
    const witness = results.find(r => r.policy_result === 'violated')?.counterexample;
    assert.equal(Object.keys(witness.inputs.row.data).length, 1);
    assert.equal(witness.result, true);
    assert.ok(results.some(r => r.coverage_gaps.some(g => g.includes('proxy traps'))));
  } else {
    const results = of('oneKey');
    assert.ok(results.some(r => r.counterexample?.inputs.row.data.keyCount === 1 && r.counterexample.result === true));
    assert.ok(results.some(r => r.coverage_gaps.some(g => g.includes('custom keys or length'))));
    assert.ok(of('mutableDefault').some(r => r.policy_result === 'unknown'));
  }
  const mutant = source
    .replace(
      ext === 'ts' ? '!!row.text' : 'bool(row.text)',
      ext === 'ts' ? 'row.text !== undefined' : 'row.text is not None',
    )
    .replace("empty(['x'])", 'empty()')
    .replace(ext === 'ts' ? 'a: 0, b: 1' : "'a': 0, 'b': 1", ext === 'ts' ? 'a: 0' : "'a': 0")
    .replace('return arg.text + suffix', 'return arg.text');
  const broken = await analyze(mutant, file);
  for (const name of ['hasText', 'supplied', 'keys', 'closure']) {
    const witness = broken(name).find((r) => r.policy_result === 'violated')?.counterexample;
    assert.ok(witness, name);
    if (name === 'hasText') assert.equal(witness.inputs.row.text, '');
    if (name === 'keys') assert.equal(witness.result, 1);
    if (name === 'closure') assert.notEqual(witness.inputs.suffix, '');
  }
}
