import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('bootstrap archives reproducible Lean proofs, TLC witnesses and finalizer coverage', t => {
  const out = process.env.VERYVERI_BOOTSTRAP_OUT ?? mkdtempSync(join(tmpdir(), 'vv-bootstrap-test-'));
  if (!process.env.VERYVERI_BOOTSTRAP_OUT) t.after(() => rmSync(out, { recursive: true, force: true }));
  execFileSync(process.execPath, ['scripts/bootstrap.mjs', '--out', out], { cwd: root, timeout: 240000 });
  const json = (label, ref = 'report.json') => JSON.parse(readFileSync(join(out, label, ref), 'utf8'));
  const proofs = json('lean').evidence;
  for (const name of ['delivery has distinct IDs', 'unique_ids agrees with pairwise ID comparisons']) {
    const proof = proofs.find(row => row.symbol === name && row.effective_level === 'proved');
    assert.equal(proof?.judgment, 'lean_property');
    const replay = json('lean', proof.backend_result_artifact);
    assert.equal(replay.format, 'veryveri.lean-replay');
    assert.equal(replay.result.ok, true);
  }
  const session = json('session').evidence;
  for (const [judgment, key, status] of [['Reachability', 'reachability', 'witness'], ['Invariant', 'invariant', 'holds']]) {
    const row = session.find(row => row.judgment === judgment);
    assert.equal(row?.effective_level, 'bounded_proved');
    const { tlc } = json('session', row.backend_artifact);
    assert.equal(tlc[key].status, status);
    assert.match(readFileSync(join(out, 'session', tlc[key].output), 'utf8'), /TLC/);
  }
  const violation = json('transfer').evidence.find(row => row.judgment === 'Invariant');
  assert.equal(violation.policy_result, 'violated');
  assert.deepEqual(violation.counterexample.trace.at(-1).state, { debit: 0, credit: 0 });
  const atomic = json('atomic-transfer').evidence.find(row => row.judgment === 'Invariant');
  assert.equal(atomic.effective_level, 'bounded_proved');
  const implementation = json('finalizer');
  assert.ok(Object.keys(implementation.sources).includes('src/evidence/compose.ts'));
  assert.ok(implementation.evidence.some(row => row.symbol.endsWith('::gradeEvidence')));
  const properties = json('finalizer/native');
  assert.equal(properties.test_mode, 'symbolic');
  assert.deepEqual(new Set(properties.evidence.map(e => e.symbol)), new Set([
    'finalizer preserves claim order', 'finalizer takes the weakest available grade',
    'finalizer gives violations precedence', 'finalizer retains inherited trust paths',
  ]));
  assert.ok(properties.evidence.every(e => e.judgment === 'symbolic_goal' && e.policy_result === 'unknown' && e.own_level === null));
});
