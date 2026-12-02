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
  renameSync,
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
  function check(directory, args, cwd = root) {
    return exec(process.execPath, [cli, 'check', ...args, '--out', join(bundle, directory)],
      { cwd, timeout: 900000, maxBuffer: 64 * 1024 * 1024 });
  }
  const bounds=join(scratch,'rows.json');
  writeFileSync(bounds, JSON.stringify({targets:{'src/evidence/index.ts::finalizeEvidence':{bounds:{'rows.length':[0,2]}}}}));
  function mutation(label,file,before,after) {
    const original=readFileSync(join(root,file),'utf8');
    assert.equal(original.split(before).length,2,'expected a unique mutation site in '+file);
    const cwd=join(scratch,'mutants',label);
    mkdirSync(join(cwd,dirname(file)),{recursive:true});
    writeFileSync(join(cwd,file),original.replace(before,after));
    return check(label,[file],cwd);
  }
  const config = join(scratch, 'fairness.json');
  writeFileSync(config, '{"fairness":false}');
  const acceptance = join(bundle, 'acceptance');
  const acceptanceTests = readdirSync(join(root, 'tests/acceptance'))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => `tests/acceptance/${name}`);
  async function testLog(name, files, env = process.env) {
    const { stdout: log } = await exec(process.execPath, ['--test', '--test-reporter=tap', ...files], {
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
  const [unit, acceptanceLog] = await parallel([
    ...suites,
    () => check('finalizer-static',['src/evidence','src/ir.ts','--config',bounds]),
    () => mutation('mutant-and','src/function/calls.ts',"terms.join(' ')}","terms.join(',')}"),
    () => mutation('mutant-interval','src/config.ts',
    '!Number.isSafeInteger(value[0]) ||\n    !Number.isSafeInteger(value[1])','!value.every(Number.isSafeInteger)'),
    () => check('functions', ['examples/functions']),
    () => check('machines', ['examples/machines']),
    () => check('unfair', ['examples/machines/request.py', '--config', config]),
  ]);
  const tests = [unit, acceptanceLog];
  renameSync(join(bundle, 'bootstrap/finalizer'), join(bundle, 'repository'));
  const self = index('repository');
  assert.ok(
    self.evidence.some((e) => e.symbol.endsWith('::finalizeEvidence') && e.own_level === 'bounded_proved'),
  );
  for (const symbol of ['withinBudget', 'carriesTrust']) {
    assert.ok(
      self.evidence.some(
        (e) => e.symbol === `src/evidence/policy.ts::${symbol}` && e.effective_level === 'proved',
      ),
    );
  }
  const quantified = ['and','tuple','usable','spelling','interval'];
  for(const name of quantified) {
    const claims=self.evidence.filter(row=>row.symbol.endsWith('::'+name) && row.judgment==='normal_postcondition');
    assert.ok(claims.some(row=>row.effective_level==='bounded_proved' && row.applicability==='normal return on legal inputs'),name);
  }
  const graphShapes = index('finalizer-static');
  const lengthChecks=graphShapes.evidence.filter(row=>row.symbol.endsWith('::finalizeEvidence') && row.judgment==='normal_postcondition');
  assert.ok(lengthChecks.some(row=>row.bounds['rows.length'][1]===0 && row.effective_level==='bounded_proved'));
  const joinMutant = index('mutant-and');
  assert.ok(joinMutant.evidence.some(e=>e.symbol.endsWith('::and') && e.counterexample?.inputs.terms?.length===2));
  const intervalMutant = index('mutant-interval');
  assert.ok(intervalMutant.evidence.some(e=>e.symbol.endsWith('::interval') &&
    e.counterexample?.inputs.value?.length===2 && e.counterexample.inputs.value.every(v=>v?.type==='hole')));
  const functions = index('functions');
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
  const machines = index('machines');
  const machineRows = machines.evidence.filter((e) => ['Invariant', 'Temporal'].includes(e.judgment));
  assert.ok(machineRows.some((e) => e.counterexample?.steps === 0));
  assert.ok(machineRows.some((e) => e.counterexample?.steps === 2));
  assert.ok(machineRows.some((e) => e.judgment === 'Temporal' && e.effective_level === 'bounded_proved'));
  const unfair = index('unfair');
  assert.ok(unfair.evidence.some((e) => e.counterexample?.cycle?.length));
  for (const label of [
    'implementation',
    'mutant-budget',
    'mutant-trust',
    'mutant-propagation',
    'composition',
  ])
    index(`bootstrap/${label}`);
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
