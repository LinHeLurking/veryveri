import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('生产代码的比较边界与间接信任变异均可由自举发现', (t) => {
  const out = process.env.VERYVERI_BOOTSTRAP_OUT ?? mkdtempSync(join(tmpdir(), 'vv-bootstrap-test-'));
  if (!process.env.VERYVERI_BOOTSTRAP_OUT) t.after(() => rmSync(out, { recursive: true, force: true }));
  execFileSync(process.execPath, ['scripts/bootstrap.mjs', '--out', out], { cwd: root, timeout: 240000 });
  function read(label) {
    return JSON.parse(readFileSync(join(out, label, 'report.json'), 'utf8'));
  }
  const implementation = read('implementation');
  const names = ['withinBudget', 'carriesTrust'];
  assert.ok(
    names.every((name) =>
      implementation.evidence.some((e) => e.symbol.endsWith(`::${name}`) && e.effective_level === 'proved'),
    ),
  );
  for (const [i, mutation] of ['mutant-budget', 'mutant-trust'].entries()) {
    const failures = read(mutation).evidence.filter((e) => e.policy_result === 'violated');
    assert.ok(
      failures.length &&
        failures.every((e) => e.symbol.endsWith(`::${names[i]}`) && e.counterexample && e.backend_artifact),
    );
  }
  const detail = execFileSync(
    process.execPath,
    ['dist/cli.js', 'show', join(out, 'composition/report.json'), '--claim', 'needsTwoSteps'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.match(detail, /depends on calls\.ts::viaChecked[^\n]*runtime_checked/);
  assert.match(detail, /depends on calls\.ts::checked[^\n]*runtime_checked/);
  const composition = read('composition');
  assert.ok(
    composition.evidence.some(
      (e) =>
        e.symbol.endsWith('::needsTwoSteps') &&
        e.effective_level === 'runtime_checked' &&
        e.policy_result === 'unmet',
    ),
  );
  assert.ok(
    composition.evidence.some(
      (e) => e.symbol.endsWith('::usesNative') && e.risk_paths.some((p) => p.claims.length >= 3),
    ),
  );
  for (const [label, status] of [
    ['finalizer', 'satisfied'],
    ['mutant-propagation', 'violated'],
  ]) {
    const report = read(label);
    const check = report.evidence.find(
      (e) => e.symbol.endsWith('::finalizeEvidence') && e.judgment === 'finite_execution',
    );
    assert.equal(check.policy_result, status);
    assert.ok(report.artifacts[check.backend_artifact] && report.artifacts[check.backend_result_artifact]);
    if (status === 'satisfied') {
      const staticGap = report.evidence.find((e) => e.symbol === check.symbol && e.judgment === 'coverage');
      if (staticGap) assert.ok(staticGap.coverage_gaps.every((gap) => !gap.includes('NewExpression')));
      const grades = report.evidence.filter(
        (e) => e.symbol.endsWith('::gradeEvidence') && e.judgment === 'normal_postcondition',
      );
      assert.ok(grades.length && grades.every((e) => e.effective_level === 'proved'));
      const budget = report.evidence.find(
        (e) => e.symbol.endsWith('::withinBudget') && e.effective_level === 'proved',
      );
      assert.ok(grades.some((e) => e.dependencies.includes(budget.claim_id)));
      assert.equal(check.effective_level, 'bounded_proved');
      assert.equal(check.explored_states_or_depth.cases, 2592);
    } else {
      assert.deepEqual(check.counterexample.chain, ['root', 'mid', 'leaf']);
    }
  }
});
