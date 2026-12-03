import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const machine = readFileSync(new URL('../../examples/machines/request.py', import.meta.url), 'utf8');
const digest = data => createHash('sha256').update(data).digest('hex');

test('the check command routes bilingual contracts to Lean alongside TLC, runtime guards and untranslated code', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'vv-contracts-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const files = {
    'identity.ts': `/** @contract
 * ensure result === x
 */
export function identity(x: bigint): bigint { return x; }
`,
    'identity.py': `def identity(x: int) -> int:
    """@contract
    ensure result == x
    """
    return x
`,
    'guard.py': `def guarded(x: int) -> int:
    assert x >= 0
    return x

def foreign(x: int) -> int:
    return opaque(x)
`,
    'request.py': machine,
  };
  for (const [name, source] of Object.entries(files)) writeFileSync(join(cwd, name), source);
  writeFileSync(join(cwd, 'veryveri.json'), JSON.stringify({ timeout_ms: 60000 }));
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], {cwd, encoding: 'utf8', timeout: 180000});
  run('check', ...Object.keys(files), '--out', 'run');
  const text = ref => readFileSync(join(cwd, 'run', ref), 'utf8');
  const report = JSON.parse(text('report.json'));
  assert.equal(report.schema_version, 1);
  assert.equal(new Set(report.evidence.map(row => row.claim_id)).size, report.evidence.length);
  for (const [name, source] of Object.entries(files)) assert.equal(report.sources[name].sha256, digest(source));
  for (const [ref, hash] of Object.entries(report.artifacts)) assert.equal(digest(text(ref)), hash);
  for (const file of ['identity.ts', 'identity.py']) {
    const proof = report.evidence.find(row => row.symbol.endsWith('::identity') && row.source_origin.file.endsWith(file));
    assert.equal(proof?.effective_level, 'proved', JSON.stringify(proof));
    assert.match(proof.backend_artifact, /\.lean$/);
    const replay = join('run', proof.backend_result_artifact);
    assert.equal(JSON.parse(text(proof.backend_result_artifact)).format, 'veryveri.lean-replay');
    assert.equal(JSON.parse(run('replay', replay, '--current')).ok, true);
    writeFileSync(join(cwd, file), files[file].replace('return x', file.endsWith('.ts') ? 'return 0n' : 'return 0'));
    const changed = spawnSync(process.execPath, [cli, 'replay', replay, '--current'], {cwd, encoding: 'utf8'});
    assert.equal(changed.status, 1, changed.stderr);
    assert.match(JSON.parse(changed.stdout).reason, /source|digest/i);
    assert.equal(JSON.parse(run('replay', replay)).ok, true);
    writeFileSync(join(cwd, file), files[file]);
  }
  const temporal = report.evidence.find(row => row.judgment === 'Temporal');
  assert.equal(temporal?.effective_level, 'bounded_proved');
  assert.ok(temporal.tool_versions.TLC);
  assert.ok(report.evidence.some(row => row.symbol.endsWith('::guarded') && row.effective_level === 'runtime_checked'));
  assert.ok(report.evidence.some(row => row.symbol.endsWith('::foreign') && row.policy_result === 'unknown'));
});
