import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { exec, parallel } from './parallel.mjs';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'dist/cli.js');
const tmp = realpathSync(tmpdir());
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--out'))
  throw Error('Usage: node scripts/snapshot.mjs [--out DIR]');
const output = resolve(args[1] ?? join(root, '.veryveri/release'));
const scratch = mkdtempSync(join(tmp, 'veryveri-release-'));
const bundle = join(scratch, 'snapshot');
const reports = [];
const sha = (data) => createHash('sha256').update(data).digest('hex');
function run(command, args, cwd = root) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', timeout: 900000, maxBuffer: 64 * 1024 * 1024 });
}
function index(directory) {
  const reportPath = join(bundle, directory, 'report.json');
  const report = JSON.parse(readFileSync(reportPath));
  const counts = {};
  assert.ok(report.evidence.length, `no evidence in ${directory}`);
  const ids = new Set(report.evidence.map((row) => row.claim_id));
  for (const [ref, digest] of Object.entries(report.artifacts))
    assert.equal(sha(readFileSync(join(dirname(reportPath), ref))), digest);
  for (const row of report.evidence) {
    for (const id of row.dependencies) assert.ok(ids.has(id), `missing dependency ${id}`);
    if (row.backend_artifact) assert.ok(report.artifacts[row.backend_artifact]);
    if (row.backend_result_artifact) assert.ok(report.artifacts[row.backend_result_artifact]);
    if (row.policy_result === 'unsafe') {
      assert.deepEqual([row.own_level, row.effective_level, row.backend_artifact], [null, null, null]);
      assert.equal(row.backend_result_artifact, undefined);
      assert.ok(row.risk_paths.some(path => path.claims.length === 1 && path.claims[0] === row.claim_id));
    }
    counts[row.policy_result] = (counts[row.policy_result] ?? 0) + 1;
  }
  reports.push({
    report: `${directory}/report.json`,
    sha256: sha(readFileSync(reportPath)),
    counts,
    sources: Object.keys(report.sources),
  });
  return report;
}
try {
  mkdirSync(bundle, { recursive: true });
  function check(directory, args, cwd = root) {
    return exec(process.execPath, [cli, 'check', ...args, '--out', join(bundle, directory)],
      { cwd, timeout: 900000, maxBuffer: 64 * 1024 * 1024 });
  }
  const config = join(scratch, 'fairness.json');
  writeFileSync(config, '{"fairness":false}');
  const acceptance = join(bundle, 'acceptance');
  const acceptanceTests = readdirSync(join(root, 'tests/acceptance'))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => `tests/acceptance/${name}`);
  async function testLog(name, files, env = process.env) {
    const { stdout: log } = await exec(process.execPath, ['--test', '--test-concurrency=2', '--test-reporter=tap', ...files], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 900000,
      maxBuffer: 32 * 1024 * 1024,
    });
    writeFileSync(join(bundle, name), log);
    const match = log.match(/^# pass (\d+)$/m);
    assert.ok(match && /^# fail 0$/m.test(log) && /^# skipped 0$/m.test(log));
    console.log(`${name}: ${match[1]} passed`);
    return { file: name, passed: Number(match[1]), sha256: sha(log) };
  }
  const suites = [
    () => testLog(
      'unit.tap',
      readdirSync(join(root, 'tests'))
        .filter((name) => name.endsWith('.test.mjs'))
        .sort()
        .map((name) => `tests/${name}`),
    ),
    () => testLog('acceptance.tap', [...acceptanceTests, 'tests/machine.test.mjs'], {
      ...process.env,
      VERYVERI_ACCEPTANCE_OUT: acceptance,
      VERYVERI_BOOTSTRAP_OUT: join(bundle, 'bootstrap'),
    }),
  ];
  const tests = [];
  for (const runSuite of suites) tests.push(await runSuite());
  await parallel([
    () => check('machines', ['examples/machines']),
    () => check('unfair', ['examples/machines/request.py', '--config', config]),
  ]);
  const self = index('bootstrap/finalizer');
  index('bootstrap/finalizer/native');
  for (const name of ['lean', 'session', 'transfer', 'atomic-transfer']) index(`bootstrap/${name}`);
  const machines = index('machines');
  const machineRows = machines.evidence.filter((e) => ['Invariant', 'Temporal'].includes(e.judgment));
  assert.ok(machineRows.some((e) => e.counterexample?.steps === 0));
  assert.ok(machineRows.some((e) => e.counterexample?.steps === 2));
  assert.ok(machineRows.some((e) => e.judgment === 'Temporal' && e.effective_level === 'bounded_proved'));
  const unfair = index('unfair');
  assert.ok(unfair.evidence.some((e) => e.counterexample?.cycle?.length));
  if (existsSync(acceptance)) for (const name of readdirSync(acceptance).sort()) index(`acceptance/${name}`);
  for (const [path, source] of Object.entries(self.sources))
    assert.equal(sha(readFileSync(resolve(root, path))), source.sha256, `source changed during checks: ${path}`);
  const manifest = { version: '0.1.0-snapshot', schema_version: 1, reports, tests };
  writeFileSync(join(bundle, 'index.json'), JSON.stringify(manifest, null, 2) + '\n');
  mkdirSync(output, { recursive: true });
  const name = 'v0.1-snapshot-evidence.tar.gz';
  run('tar', ['-czf', join(output, name), '-C', scratch, 'snapshot']);
  const archive = readFileSync(join(output, name));
  const listing = run('tar', ['-tzf', join(output, name)]);
  for (const record of reports) assert.ok(listing.split('\n').includes('snapshot/' + record.report));
  writeFileSync(
    join(output, 'snapshot.json'),
    JSON.stringify({ ...manifest, archive: name, sha256: sha(archive), bytes: archive.length }, null, 2) + '\n',
  );
  const csv=(value)=>'"'+String(value ?? '').replaceAll('"','""')+'"';
  const inventory=[['函数','源码文件','行','列','范围','路径条件','阻断原因','调用链','claim_id']];
  for(const e of self.evidence.filter(row=>row.policy_result==='unknown')) {
    const loc=e.source_origin;
    inventory.push([e.symbol,loc.file,loc.line,loc.column,e.scope,e.path_condition,e.coverage_gaps.join(' | '),
      (e.coverage_trace ?? []).map(f=>f.symbol+' '+f.loc.file+':'+f.loc.line+' '+f.reason).join(' -> '),e.claim_id]);
  }
  writeFileSync(join(output,'unknowns.csv'),'\ufeff'+inventory.map(row=>row.map(csv).join(',')).join('\n')+'\n');
  console.log(`Saved ${reports.length} verified reports in ${join(output, name)} (${archive.length} bytes)`);
} finally {
  assert.equal(realpathSync(scratch), scratch);
  assert.equal(dirname(scratch), tmp);
  assert.ok(basename(scratch).startsWith('veryveri-release-'));
  if (existsSync(scratch)) rmSync(scratch, { recursive: true });
}
