import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
const scratch = mkdtempSync(join(tmp, 'veryveri-release-'));
const output = join(root, 'evidence');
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
  function check(directory, args) {
    run(process.execPath, [cli, 'check', ...args, '--out', join(bundle, directory)]);
    return index(directory);
  }
  const self = check('repository', ['src']);
  for (const symbol of ['withinBudget', 'carriesTrust']) {
    assert.ok(
      self.evidence.some(
        (e) => e.symbol === `src/evidence/policy.ts::${symbol}` && e.effective_level === 'proved',
      ),
    );
  }
  const functions = check('functions', ['examples/functions']);
  assert.ok(functions.evidence.some((e) => e.policy_result === 'violated' && e.judgment === 'division_domain'));
  assert.ok(
    functions.evidence.some(
      (e) => e.symbol.endsWith('withdraw.ts::withdraw') && e.effective_level === 'bounded_proved',
    ),
  );
  assert.ok(
    functions.evidence.some(
      (e) => e.symbol.endsWith('withdraw.py::withdraw') && e.effective_level === 'bounded_proved',
    ),
  );
  const machines = check('machines', ['examples/machines']);
  const machineRows = machines.evidence.filter((e) => ['Invariant', 'Temporal'].includes(e.judgment));
  assert.ok(machineRows.some((e) => e.counterexample?.steps === 0));
  assert.ok(machineRows.some((e) => e.counterexample?.steps === 2));
  assert.ok(machineRows.some((e) => e.judgment === 'Temporal' && e.effective_level === 'bounded_proved'));
  const config = join(scratch, 'fairness.json');
  writeFileSync(config, '{"fairness":false}');
  const unfair = check('unfair', ['examples/machines/request.py', '--config', config]);
  assert.ok(unfair.evidence.some((e) => e.counterexample?.cycle?.length));
  run(process.execPath, ['scripts/bootstrap.mjs', '--out', join(bundle, 'bootstrap')]);
  for (const label of ['implementation', 'mutant-budget', 'mutant-trust', 'composition'])
    index(`bootstrap/${label}`);
  const acceptance = join(bundle, 'acceptance');
  const acceptanceTests = readdirSync(join(root, 'tests/acceptance'))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => `tests/acceptance/${name}`);
  function testLog(name, files, env = process.env) {
    const log = execFileSync(process.execPath, ['--test', '--test-reporter=tap', ...files], {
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
  const tests = [
    testLog(
      'unit.tap',
      readdirSync(join(root, 'tests'))
        .filter((name) => name.endsWith('.test.mjs'))
        .sort()
        .map((name) => `tests/${name}`),
    ),
    testLog('acceptance.tap', [...acceptanceTests, 'tests/machine.test.mjs'], {
      ...process.env,
      VERYVERI_ACCEPTANCE_OUT: acceptance,
    }),
  ];
  for (const name of readdirSync(acceptance).sort()) index(`acceptance/${name}`);
  for (const [path, source] of Object.entries(self.sources))
    assert.equal(sha(readFileSync(join(root, path))), source.sha256, `source changed during checks: ${path}`);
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
  console.log(`Saved ${reports.length} verified reports in ${join(output, name)} (${archive.length} bytes)`);
} finally {
  assert.equal(realpathSync(scratch), scratch);
  assert.equal(dirname(scratch), tmp);
  assert.ok(basename(scratch).startsWith('veryveri-release-'));
  if (existsSync(scratch)) rmSync(scratch, { recursive: true });
}
