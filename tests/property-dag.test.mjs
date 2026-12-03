import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const spec = 'examples/properties/evidence/finalizer.test.ts';
const index = 'src/evidence/index.ts';
const policy = 'src/evidence/policy.ts';
const funcs = ['gradesMatch', 'policiesMatch', 'inputOrderMatches', 'pathsMatch'];
const sha = input => createHash('sha256').update(input).digest('hex');

function project(t, replacements = {}) {
  const tmp = realpathSync(tmpdir());
  const cwd = mkdtempSync(join(tmp, 'vv-dag-'));
  t.after(() => {
    assert.equal(realpathSync(cwd), cwd);
    assert.equal(dirname(cwd), tmp);
    rmSync(cwd, { recursive: true });
  });
  for (const file of [spec, index, policy, 'src/ir.ts', 'examples/properties/evidence/graphs.ts']) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    let text = readFileSync(join(root, file), 'utf8');
    const change = replacements[file];
    if (change) {
      assert.equal(text.split(change[0]).length, 2);
      text = text.replace(change[0], change[1]);
    }
    writeFileSync(join(cwd, file), text);
  }
  return cwd;
}

function run(cwd, mode, expectedExit = 0) {
  const out = join(cwd, `report-${mode}`);
  const proc = spawnSync(process.execPath, [join(root, 'dist/cli.js'), 'test', spec, '--out', out, '--mode', mode],
    { cwd, timeout: 120000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' });
  assert.equal(proc.status, expectedExit, proc.error?.message ?? `${proc.stderr}\n${proc.stdout}`);
  const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  for (const [file, hash] of Object.entries(report.artifacts)) assert.equal(sha(readFileSync(join(out, file))), hash);
  for (const file of [spec, index, policy]) assert.equal(report.sources[join(cwd, file)].sha256, sha(readFileSync(join(cwd, file))));
  return { report, out };
}

function checkFinite(report, broken) {
  const rows = report.evidence.filter(row => row.judgment === 'host_finite');
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map(row => row.claim_id)).size, 4);
  for (const f of funcs) {
    const row = rows.find(row => row.predicate.includes(f));
    assert.ok(row, f);
    assert.equal(row.explored_states_or_depth.attempted, 2592);
    if (f === broken) {
      assert.equal(row.policy_result, 'violated');
      assert.equal(row.effective_level, null);
      assert.ok(row.explored_states_or_depth.failed > 0);
      assert.equal(row.explored_states_or_depth.failed + row.explored_states_or_depth.passed, 2592);
    } else {
      assert.deepEqual([row.policy_result, row.effective_level, row.explored_states_or_depth.passed], ['satisfied', 'bounded_proved', 2592]);
    }
  }
  return rows.find(row => row.policy_result === 'violated');
}

test('the native tuples cover every graph, grade assignment, budget, trust choice and input ordering once', () => {
  const text = execFileSync(process.execPath, ['--no-warnings', '--experimental-loader', './dist/runtime/loader.js', '--input-type=module', '-e',
    `import {graphCases} from './examples/properties/evidence/graphs.ts'; console.log(JSON.stringify([...graphCases()]));`], {cwd: root, encoding: 'utf8', maxBuffer: 2 ** 22});
  const seen = new Set();
  const levels = ['runtime_checked', 'bounded_proved', 'proved'];
  const edges = ['root/mid', 'root/leaf', 'mid/leaf'];
  for (const [g] of JSON.parse(text)) {
    const selected = g.edges.map(edge => edge.join('/'));
    assert.ok(selected.every(edge => edges.includes(edge)) && new Set(selected).size === selected.length);
    const grades = ['root', 'mid', 'leaf'].map(id => g.levels[id]);
    assert.ok(grades.every(level => levels.includes(level)));
    assert.equal(typeof g.trustedLeaf, 'boolean');
    assert.ok([0,1,2].includes(g.budget));
    assert.ok(['root/mid/leaf','leaf/mid/root'].includes(g.order.join('/')));
    const key = JSON.stringify([selected.sort(), grades, g.trustedLeaf, g.budget, g.order]);
    assert.ok(!seen.has(key));
    seen.add(key);
  }
  assert.equal(seen.size, 2 ** 3 * 3 ** 3 * 2 * 3 * 2);
});

test('native test checks 2,592 finite graphs and the scoped, independently replayable induction rule', t => {
  const cwd = project(t);
  const { report, out } = run(cwd, 'all');
  checkFinite(report);
  const rule = report.evidence.find(row => row.judgment === 'dag_rank_induction');
  assert.equal(rule.effective_level, 'proved', rule.stop_reason);
  assert.match(rule.scope, /strict descent/);
  assert.equal(rule.symbol, 'EvidenceDag.rank_is_reachable_min');
  const detail = JSON.parse(readFileSync(join(out, rule.backend_result_artifact), 'utf8'));
  for (const path of [index, policy]) assert.equal(detail.sourceBinding.inputs[join(cwd, path)], sha(readFileSync(join(cwd, path))));
  const output = execFileSync('elan', ['run', 'leanprover/lean4:v4.36.0', 'lean', join(out, rule.backend_artifact)], {encoding: 'utf8'});
  assert.match(output, /'EvidenceDag.rank_is_reachable_min' (depends on axioms|does not depend on any axioms)/);
  const host = report.evidence.filter(row => row.symbol === join(cwd,index) + '::finalizeEvidence');
  assert.ok(host.every(row => row.own_level === null));
  for (const [kind, words] of [['grade', /DFS invariant/], ['policy', /deny\/approved/], ['paths', /diamonds/], ['order', /rows\.map/]]) {
    const refinement = host.find(r => r.judgment === `dag_refinement_${kind}`);
    assert.equal(refinement.policy_result, 'unknown');
    assert.ok(refinement.coverage_gaps.some(g => words.test(g)));
    if (kind === 'grade') assert.deepEqual(refinement.dependencies, [rule.claim_id]);
  }
});

test('dropping cross-layer trust produces a real failing tuple and isolates the path assertion', t => {
  const cwd = project(t, {[index]: ['of child.risk_paths ?? []', 'of (child.risk_paths ?? []).filter(path => path.claims.length === 1)']});
  const { report } = run(cwd, 'all', 1);
  const row = checkFinite(report, 'pathsMatch');
  const input = row.counterexample.inputs.input;
  assert.equal(input.trustedLeaf, true);
  assert.ok(input.edges.some(([a,b]) => a === 'root' && b === 'mid'));
  assert.ok(input.edges.some(([a,b]) => a === 'mid' && b === 'leaf'));
  assert.ok(!report.evidence.some(r => r.judgment === 'dag_rank_induction'));
  assert.match(report.evidence.find(r => r.judgment === 'dag_refinement_grade').coverage_gaps.join(' '), /do not match/);
});

test('a similarly named unrelated implementation cannot acquire a DAG proof or refinement rows', t => {
  const cwd = project(t);
  const file = join(cwd, index);
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, original.slice(0, original.indexOf('export function finalizeEvidence(')) +
    'export function finalizeEvidence(rows: Evidence[], config: Config): Evidence[] { return rows; }\n');
  const { report } = run(cwd, 'symbolic');
  assert.ok(!report.evidence.some(row => row.judgment.startsWith('dag_')));
});

test('a reversed rank comparison reaches Lean and fails the step lemma', t => {
  const cwd = project(t, {[index]: ['rank[child.effective_level] < rank[effective]', 'rank[child.effective_level] > rank[effective]']});
  const { report, out } = run(cwd, 'symbolic');
  const row = report.evidence.find(r => r.judgment === 'dag_rank_induction');
  assert.equal(row.effective_level, null);
  assert.equal(row.policy_result, 'unknown');
  const source = readFileSync(join(out, row.backend_artifact), 'utf8');
  assert.ok(source.includes('if child > parent then child else parent'));
  const checked = JSON.parse(readFileSync(join(out, row.backend_result_artifact), 'utf8'));
  assert.equal(checked.ok, false);
  assert.match(checked.output, /error:/);
});
