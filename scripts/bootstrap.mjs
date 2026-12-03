import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, parallel } from './parallel.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'dist/cli.js');
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--out'))
  throw Error('Usage: node scripts/bootstrap.mjs [--out DIR]');
const output = resolve(args[1] ?? join(root, '.veryveri/bootstrap'));
const options = { cwd: root, timeout: 240000, maxBuffer: 64 * 1024 * 1024 };
const digest = contents => createHash('sha256').update(contents).digest('hex');

async function check(label, command, inputs, expectedExit = 0) {
  const out = join(output, label);
  let code = 0;
  try {
    await exec(process.execPath, [cli, command, ...inputs, '--out', out], options);
  } catch (error) {
    if (error.code !== expectedExit) throw error;
    code = error.code;
  }
  assert.equal(code, expectedExit, label);
  const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  assert.equal(report.schema_version, 1);
  assert.ok(report.evidence.length, `Empty bootstrap report: ${label}`);
  const files = new Map();
  for (const [ref, hash] of Object.entries(report.artifacts)) {
    const path = resolve(out, ref), rel = relative(out, path);
    assert.ok(!isAbsolute(ref) && rel !== '..' && !rel.startsWith(`..${sep}`));
    const contents = readFileSync(path, 'utf8');
    assert.equal(digest(contents), hash, ref);
    files.set(ref, contents);
  }
  assert.ok(files.has(report.ir_artifact));
  for (const [file, source] of Object.entries(report.sources)) {
    assert.equal(report.artifacts[source.artifact], source.sha256, file);
    assert.equal(files.get(source.artifact), readFileSync(resolve(root, file), 'utf8'), file);
  }
  const ids = new Set(report.evidence.map(row => row.claim_id));
  assert.equal(ids.size, report.evidence.length);
  for (const row of report.evidence) {
    assert.ok(row.dependencies.every(id => ids.has(id)), row.claim_id);
    for (const ref of [row.backend_artifact, row.backend_result_artifact]) if (ref) assert.ok(files.has(ref), ref);
  }
  return { report, files, out };
}

async function lean() {
  const { report, files, out } = await check('lean', 'test', [
    'examples/properties/ts/ids.test.ts', 'examples/properties/python/unique_ids.verify.py',
  ]);
  const proofs = report.evidence.filter(row => row.judgment === 'lean_property');
  for (const name of ['delivery has distinct IDs', 'unique_ids agrees with pairwise ID comparisons']) {
    const row = proofs.find(row => row.symbol === name && row.effective_level === 'proved');
    assert.ok(row, `Missing Lean proof for ${name}`);
    const archive = JSON.parse(files.get(row.backend_result_artifact));
    assert.equal(archive.format, 'veryveri.lean-replay');
    assert.equal(archive.result.ok, true);
    assert.equal(archive.source, files.get(row.backend_artifact));
    await exec(process.execPath, [cli, 'replay', join(out, row.backend_result_artifact), '--current'], options);
  }
}

async function session() {
  const { report, files } = await check('session', 'test', ['examples/properties/session/session.verify.ts']);
  for (const [judgment, name, status] of [['Reachability', 'reachability', 'witness'], ['Invariant', 'invariant', 'holds']]) {
    const row = report.evidence.find(row => row.judgment === judgment);
    assert.equal(row?.effective_level, 'bounded_proved', judgment);
    const archive = JSON.parse(files.get(row.backend_artifact));
    const checked = archive.tlc[name];
    assert.ok(archive.graph.stats.complete && row.tool_versions.TLC);
    assert.equal(checked.status, status);
    for (const ref of [checked.specification, checked.configuration, checked.output]) assert.ok(files.has(ref), ref);
  }
}

async function transfer(atomic) {
  const label = atomic ? 'atomic-transfer' : 'transfer';
  const entry = atomic ? 'atomic_transfer.verify.ts' : 'transfer.verify.ts';
  const { report, files } = await check(label, 'test', [`examples/properties/models/${entry}`], atomic ? 0 : 1);
  const row = report.evidence.find(row => row.judgment === 'Invariant');
  assert.ok(row?.tool_versions.TLC);
  const checked = JSON.parse(files.get(row.backend_artifact));
  for (const ref of [checked.specification, checked.configuration, checked.output]) assert.ok(files.has(ref), ref);
  if (atomic) assert.equal(row.effective_level, 'bounded_proved');
  else {
    assert.equal(row.policy_result, 'violated');
    assert.deepEqual(row.counterexample.trace.at(-1).state, { debit: 0, credit: 0 });
  }
}

// Let Lean compile and replay the archived theorems without competing with TLC JVMs.
await lean();
await parallel([
  session, () => transfer(false), () => transfer(true),
  () => check('finalizer', 'check', ['src/evidence', 'src/ir.ts']),
  async () => {
    const { report } = await check('finalizer/native', 'test', ['examples/properties/evidence/finalizer.test.ts']);
    for (const name of ['finalizer preserves claim order', 'finalizer takes the weakest available grade',
      'finalizer gives violations precedence', 'finalizer retains inherited trust paths'])
      assert.ok(report.evidence.some(row => row.symbol === name), name);
  },
]);
console.log(`Bootstrap reports saved in ${output}`);
