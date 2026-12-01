import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { loadConfig } from '../dist/config.js';
import { discover } from '../dist/report.js';
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vv-cli-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('default configuration and per-target domains validate before analysis', (t) => {
  const dir = fixture(t),
    config = join(dir, 'config.json');
  assert.equal(loadConfig().maxDowngrade, 1);
  writeFileSync(
    config,
    JSON.stringify({ max_downgrade: 0, targets: { withdraw: { bounds: { amount: [0, 100] } } } }),
  );
  assert.deepEqual(loadConfig(config).targets.withdraw.bounds.amount, [0, 100]);
  for (const input of [
    { max_downgrade: -1 },
    { bounds: [3, 1] },
    { asserts: 'no' },
    { trust: 'maybe' },
    { bogus: 1 },
  ]) {
    writeFileSync(config, JSON.stringify(input));
    assert.throws(() => loadConfig(config));
  }
});

test('directory discovery de-duplicates inputs and excludes generated paths', (t) => {
  const dir = fixture(t);
  for (const child of ['src/evidence', 'out', 'node_modules', 'dist']) {
    mkdirSync(join(dir, child), { recursive: true });
    writeFileSync(join(dir, child, 'fn.ts'), '');
  }
  const files = discover([dir, join(dir, 'src')], join(dir, 'out'));
  assert.equal(files.length, 1);
  assert.match(files[0], /src\/evidence\/fn.ts$/);
});

test('check and show pin the original source, IR, SMT query and report after a repair', (t) => {
  const cwd = fixture(t);
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  const original = 'def divide(n: int, d: int) -> int:\n    return n // d\n';
  writeFileSync(join(cwd, 'demo.py'), original);
  run('check', '--out', 'reports');
  const reports = join(cwd, 'reports');
  const archived = readdirSync(reports).find((name) => /^report-.*\.json$/.test(name));
  const first = JSON.parse(readFileSync(join(reports, archived)));
  const row = first.evidence.find((r) => r.policy_result === 'violated' && r.source_origin.line === 2);
  assert.ok(row?.backend_artifact);
  assert.match(JSON.stringify(row.counterexample), /"d"\s*:\s*"?0\b/);
  for (const [ref, hash] of Object.entries(first.artifacts))
    assert.equal(
      createHash('sha256')
        .update(readFileSync(join(reports, ref)))
        .digest('hex'),
      hash,
    );
  assert.equal(readFileSync(join(reports, first.sources['demo.py'].artifact), 'utf8'), original);
  writeFileSync(
    join(cwd, 'demo.py'),
    original.replace('    return', '    if d == 0:\n        return 0\n    return'),
  );
  run('check', 'demo.py', '--out', 'reports');
  const current = JSON.parse(readFileSync(join(reports, 'report.json')));
  assert.ok(!current.evidence.some((r) => r.policy_result === 'violated'));
  assert.match(run('show', join(reports, archived), '--claim', row.claim_id), /counterexample/);
  assert.equal(readdirSync(reports).filter((name) => /^report-.*\.json$/.test(name)).length, 2);
  const error = spawnSync(process.execPath, [cli, 'check', '--out'], { cwd, encoding: 'utf8' });
  assert.equal(error.status, 2);
  assert.match(error.stderr, /requires a value/);
});
