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

test('summary and show include direct unsafe sources and read the historical status', (t) => {
  const cwd = fixture(t);
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  const source = readFileSync(new URL('../examples/functions/dependencies.ts', import.meta.url));
  writeFileSync(join(cwd, 'lib.ts'), source);
  const summary = run('check', 'lib.ts', '--out', 'reports');
  const reportPath = join(cwd, 'reports/report.json');
  const report = JSON.parse(readFileSync(reportPath));
  const leaf = report.evidence.find(row => row.policy_result === 'unsafe');
  assert.ok(leaf);
  const path = leaf.risk_paths[0];
  const { loc, symbol } = path.trusted_scope;
  const chain = `unsafe ${path.claims.join(' -> ')} -> ${symbol} (unaudited) at ${loc.file}:${loc.line}:${loc.column}`;
  assert.ok(summary.includes(chain));
  assert.ok(run('show', reportPath, '--claim', leaf.claim_id).includes(chain));
  leaf.policy_result = 'assumed'; // spelling used by older schema-version 1 reports
  const historical = JSON.stringify(report);
  writeFileSync(reportPath, historical);
  const loaded = JSON.parse(run('show', reportPath, '--json', '--claim', leaf.claim_id)).evidence[0];
  assert.equal(loaded.policy_result, 'unsafe');
  assert.deepEqual(loaded.risk_paths, leaf.risk_paths);
  assert.equal(readFileSync(reportPath, 'utf8'), historical);
});

test('check and show pin source, IR and reports across a guard change', (t) => {
  const cwd = fixture(t);
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  const original = 'def guarded(n: int) -> int:\n    assert n >= 0\n    return n\n';
  writeFileSync(join(cwd, 'demo.py'), original);
  run('check', '--out', 'reports');
  const reports = join(cwd, 'reports');
  const archived = readdirSync(reports).find((name) => /^report-.*\.json$/.test(name));
  const first = JSON.parse(readFileSync(join(reports, archived)));
  const row = first.evidence.find(r => r.judgment === 'runtime_guard' && r.source_origin.line === 2);
  assert.equal(row?.effective_level, 'runtime_checked');
  assert.equal(row.source_origin.version, first.sources['demo.py'].sha256);
  assert.ok(first.artifacts[first.ir_artifact]);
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
    original.replace('    assert n >= 0\n', ''),
  );
  run('check', 'demo.py', '--out', 'reports');
  const current = JSON.parse(readFileSync(join(reports, 'report.json')));
  assert.ok(!current.evidence.some(r => r.judgment === 'runtime_guard'));
  assert.notEqual(current.sources['demo.py'].sha256, first.sources['demo.py'].sha256);
  assert.match(run('show', join(reports, archived), '--claim', row.claim_id), /runtime_checked/);
  assert.equal(readdirSync(reports).filter((name) => /^report-.*\.json$/.test(name)).length, 2);
  const error = spawnSync(process.execPath, [cli, 'check', '--out'], { cwd, encoding: 'utf8' });
  assert.equal(error.status, 2);
  assert.match(error.stderr, /requires a value/);
});
