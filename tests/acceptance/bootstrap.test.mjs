import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('生产代码的比较边界与间接信任变异均可由自举发现', (t) => {
  const out = mkdtempSync(join(tmpdir(), 'vv-bootstrap-test-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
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
});
