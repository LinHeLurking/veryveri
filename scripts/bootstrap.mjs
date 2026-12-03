import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { archive } from '../dist/report.js';
import { makeEvidence } from '../dist/evidence/index.js';
import { exec, parallel } from './parallel.mjs';
import { checkFinalizer, domain } from './finalizer-domain.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = resolve(root, 'dist/cli.js');
const policyFile = 'src/evidence/policy.ts';
const policy = readFileSync(resolve(root, policyFile), 'utf8');
const indexFile = 'src/evidence/index.ts';
const nativeSpec = 'examples/properties/evidence/finalizer.test.ts';
const nativeOracle = 'examples/properties/evidence/graphs.ts';
const index = readFileSync(resolve(root, indexFile), 'utf8');
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--out'))
  throw Error('Usage: node scripts/bootstrap.mjs [--out DIR]');
const output = resolve(args[1] ?? join(root, 'evidence/bootstrap'));
const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'veryveri-bootstrap-'));
const sha = (text) => createHash('sha256').update(text).digest('hex');
const z3 =
  process.env.VERYVERI_Z3 || (existsSync(join(root, '.venv/bin/z3')) ? join(root, '.venv/bin/z3') : 'z3');

function run(command, argv, cwd) {
  const proc = spawnSync(command, argv, {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (proc.error) throw proc.error;
  assert.equal(proc.status, 0, `${command} ${argv.join(' ')}\n${proc.stdout}\n${proc.stderr}`);
  return proc.stdout;
}

const configFile = join(scratch, 'config.json');
function runCheck(args, cwd) {
  return exec(process.execPath, [cli, 'check', ...args], { cwd, timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
}

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function replaceOnce(text, before, after) {
  assert.equal(text.split(before).length, 2, `mutation site must be unique: ${before}`);
  return text.replace(before, after);
}

async function check(label, cwd, source) {
  const out = join(output, label);
  await runCheck([source, '--config', configFile, '--out', out], cwd);
  const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  assert.equal(report.schema_version, 1);
  assert.deepEqual(report.diagnostics, []);
  assert.ok(report.evidence.length, `no evidence for ${source}`);
  const text = readFileSync(join(cwd, source), 'utf8');
  assert.equal(report.sources[source].sha256, sha(text));
  const files = new Map();
  for (const [ref, expected] of Object.entries(report.artifacts)) {
    const rel = relative(out, resolve(out, ref));
    assert.ok(
      !isAbsolute(ref) && rel !== '..' && !rel.startsWith(`..${sep}`),
      `artifact escapes report: ${ref}`,
    );
    const contents = readFileSync(join(out, ref), 'utf8');
    assert.equal(sha(contents), expected, `artifact digest: ${ref}`);
    files.set(ref, contents);
  }
  assert.equal(files.get(report.sources[source].artifact), text);
  assert.ok(files.has(report.ir_artifact));
  const ids = new Map(report.evidence.map((row) => [row.claim_id, row]));
  assert.equal(ids.size, report.evidence.length);
  for (const row of report.evidence) {
    for (const id of row.dependencies) assert.ok(ids.has(id), `dangling ${row.claim_id} -> ${id}`);
    if (row.backend_artifact) assert.ok(files.has(row.backend_artifact));
    for (const loc of [row.source_origin, ...row.source_map]) {
      assert.equal(loc.file, source);
      assert.ok(loc.line > 0 && loc.endLine >= loc.line && loc.endLine <= text.split('\n').length);
    }
  }
  return { report, files, out, source, text, ids };
}

// Read back only the report and the sent formula. An independent Z3 process
// checks the archived query for the exact property (including both mutants).
function replay(runData, row, expected) {
  const query = runData.files.get(row.backend_artifact);
  assert.ok(query?.includes('(check-sat)'), `missing SMT query for ${row.claim_id}`);
  assert.match(query, /\(assert\s/);
  // An archived SAT query may also request a model. Drop only the trailing
  // commands so replay tests exactly the original satisfiability question.
  const firstCheck = query.indexOf('(check-sat)') + '(check-sat)'.length;
  const path = join(scratch, 'replay.smt2');
  write(path, query.slice(0, firstCheck));
  const responses = run(z3, ['-smt2', path], scratch).trim().split('\n');
  assert.deepEqual(
    responses.filter((s) => ['sat', 'unsat', 'unknown'].includes(s)),
    [expected],
    row.claim_id,
  );
}

function ensures(data, name) {
  const rows = data.report.evidence.filter(
    (e) =>
      e.symbol === `${data.source}::${name}` &&
      e.observation_events.includes('return') &&
      e.judgment === 'normal_postcondition',
  );
  assert.ok(rows.length, `missing normal ensure for ${name}`);
  return rows;
}

const properties = {
  withinBudget: 'result === (target - actual <= budget)',
  carriesTrust: 'result === !(!direct && !inherited)',
};
function checkPolicy(data, broken) {
  const expectedFailures = new Set();
  for (const [name, property] of Object.entries(properties)) {
    const rows = ensures(data, name);
    const line = data.text.split('\n').findIndex((l) => l.includes(`ensure ${property}`)) + 1;
    assert.ok(line > 0);
    let failing = 0;
    for (const row of rows) {
      assert.ok(row.predicate.includes(property), `wrong predicate ${row.predicate}`);
      assert.equal(row.source_origin.line, line);
      assert.equal(row.target_level, 'proved');
      assert.equal(row.scope, 'declared input types');
      assert.equal(row.bounds, null);
      assert.equal(row.applicability, 'normal return on legal inputs');
      assert.ok(row.path_condition);
      assert.deepEqual(row.dependencies, []);
      assert.deepEqual(row.trusted_scopes, []);
      assert.deepEqual(row.coverage_gaps, []);
      assert.ok(row.completion);
      if (row.policy_result === 'violated') {
        assert.equal(name, broken);
        const { inputs, result } = row.counterexample;
        if (name === 'withinBudget') {
          assert.equal(BigInt(inputs.actual) + BigInt(inputs.budget), BigInt(inputs.target));
        } else assert.deepEqual(inputs, { direct: false, inherited: true });
        assert.equal(result, false);
        expectedFailures.add(row.claim_id);
        ++failing;
        replay(data, row, 'sat');
      } else {
        assert.deepEqual(
          [row.policy_result, row.effective_level, row.own_level, row.counterexample],
          ['satisfied', 'proved', 'proved', null],
        );
        replay(data, row, 'unsat');
      }
    }
    assert.equal(failing > 0, name === broken, `wrong mutation detection for ${name}`);
  }
  assert.deepEqual(
    new Set(data.report.evidence.filter((r) => r.policy_result === 'violated').map((r) => r.claim_id)),
    expectedFailures,
  );
}

// Load the same finalizer with the selected source implementation. These
// fixed input/output examples exercise the actual code that consumes each
// helper, independently of the TypeScript extractor and proof contracts.
async function loadRuntime(cwd, indexText, policyText) {
  const runtime = join(scratch, cwd === root ? 'baseline-runtime' : relative(scratch, cwd), 'runtime');
  for (const [name, source] of [
    ['index', indexText],
    ['policy', policyText],
  ]) {
    const js = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    write(join(runtime, `${name}.js`), js);
  }
  write(join(runtime, 'package.json'), '{"type":"module"}');
  return import(pathToFileURL(join(runtime, 'index.js')).href);
}

async function checkRuntime(cwd, text, broken) {
  const { finalizeEvidence, makeEvidence } = await loadRuntime(cwd, index, text);
  const loc = { file: 'oracle.ts', line: 1, column: 1, endLine: 1, endColumn: 2 };
  const evidence = (id, fields) =>
    makeEvidence({
      claim_id: id,
      symbol: id,
      source_origin: loc,
      predicate: 'result >= 0',
      judgment: 'ensure',
      own_level: 'proved',
      ...fields,
    });
  const scope = {
    symbol: 'native',
    loc,
    reason: 'native binding',
    contract: 'ensure result >= 0',
    digest: 'oracle',
    audit_status: 'unaudited',
  };
  const rows = finalizeEvidence(
    [
      evidence('root', { dependencies: ['mid'] }),
      evidence('mid', { dependencies: ['leaf'] }),
      evidence('leaf', {
        own_level: 'runtime_checked',
        target_level: 'runtime_checked',
        trusted_scopes: [scope],
      }),
      evidence('boundary', { own_level: 'runtime_checked', target_level: 'bounded_proved' }),
    ],
    { maxDowngrade: 1, trust: 'allow', audits: {} },
  );
  assert.deepEqual([rows[0].policy_result, rows[0].effective_level], ['unmet', 'runtime_checked']);
  assert.equal(rows[3].policy_result, broken === 'withinBudget' ? 'unmet' : 'accepted_with_downgrade');
  assert.deepEqual(
    rows[0].risk_paths.map((p) => p.claims),
    broken === 'carriesTrust' ? [] : [['root', 'mid', 'leaf']],
  );
}

// Keep the static coverage result alongside a separate, finite execution claim.
// Execute only this repository's two self-check modules, compiled from the archived inputs.
async function checkGraphs(label, cwd, inputs) {
  const out = join(output, label);
  await runCheck([...inputs, '--out', out], cwd);
  const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  const stored = ref => {
    const text = readFileSync(join(out, ref), 'utf8');
    assert.equal(sha(text), report.artifacts[ref]);
    return text;
  };
  // Run the normal native test entry point. The separate report retains its IR,
  // scoped symbolic results and source-mapped evidence for each of the four assertions.
  const nativeOut = join(out, 'native');
  if (cwd !== root) for (const file of [nativeSpec, nativeOracle, 'src/ir.ts']) {
    write(join(cwd, file), readFileSync(join(root, file), 'utf8'));
  }
  const expectedFailure = label === 'mutant-propagation';
  try {
    await exec(process.execPath, [cli, 'test', nativeSpec, '--out', nativeOut], { cwd, timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
    assert.equal(expectedFailure, false, 'native mutation escaped the four assertions');
  } catch (error) {
    if (!expectedFailure || error.code !== 1) throw error;
  }
  const native = JSON.parse(readFileSync(join(nativeOut, 'report.json'), 'utf8'));
  const finite = native.evidence.filter(row => row.judgment === 'host_finite');
  assert.equal(finite.length, 4);
  const cases = 2592;
  for (const pred of ['gradesMatch', 'policiesMatch', 'inputOrderMatches', 'pathsMatch']) {
    const row = finite.find(r => r.predicate.includes(pred));
    assert.equal(row?.explored_states_or_depth?.attempted, cases, pred);
    assert.equal(row.policy_result, expectedFailure && pred === 'pathsMatch' ? 'violated' : 'satisfied', pred);
  }
  for (const file of [indexFile, policyFile]) assert.equal(native.sources[resolve(cwd, file)].sha256, report.sources[file].sha256);
  let counterexample = null;
  const failed = finite.find(row => row.counterexample);
  if (failed) {
    const runtime = await loadRuntime(join(scratch, label + '-execution'),
      stored(report.sources[indexFile].artifact), stored(report.sources[policyFile].artifact));
    // Reproduce the first failing tuple against the archived implementation and
    // the original independent oracle, retaining the missing chain for `show`.
    ({ counterexample } = checkFinalizer(runtime.finalizeEvidence, runtime.makeEvidence, [failed.counterexample.inputs.input]));
    assert.ok(counterexample);
  }
  const ir = JSON.parse(stored(report.ir_artifact));
  const fn = ir.find(source => source.file === indexFile).functions.find(fn => fn.name === 'finalizeEvidence');
  const store = archive(out);
  const oracle = store.artifact('finalizer-domain.mjs', readFileSync(new URL('./finalizer-domain.mjs', import.meta.url), 'utf8'));
  const model = store.artifact('finite-graph-check.json', JSON.stringify({
    domain, oracle, native_report: { path: 'native/report.json', sha256: sha(readFileSync(join(nativeOut, 'report.json'))) },
    assertions: finite.map(row => ({ claim_id: row.claim_id, predicate: row.predicate, policy_result: row.policy_result, counts: row.explored_states_or_depth })),
    implementation: [indexFile, policyFile].map(file => report.sources[file]),
    compiler: ts.version, target: 'ES2022', module: 'ESNext',
  }, null, 2));
  const result = store.artifact('finite-graph-result.json', JSON.stringify({ cases, counterexample }, null, 2));
  report.evidence.push(makeEvidence({
    symbol: fn.symbol, source_origin: fn.loc, judgment: 'finite_execution',
    predicate: 'Each claim inherits the weakest reachable level and all paths to the trusted leaf; its gate respects the budget.',
    observation_events: ['return'], applicability: 'enumerated three-node evidence graphs',
    bounds: domain, scope: domain.scope, target_level: 'bounded_proved',
    own_level: counterexample ? null : 'bounded_proved', policy_result: counterexample ? 'violated' : 'satisfied',
    completion: !counterexample, counterexample, explored_states_or_depth: { cases },
    stop_reason: counterexample ? 'counterexample found' : 'domain exhausted',
    tool_versions: { node: process.version, typescript: ts.version },
    backend_artifact: model, backend_result_artifact: result,
  }));
  Object.assign(report.artifacts, store.artifacts);
  store.save(report);
  console.log(label, cases, 'graph cases,', counterexample ? 'counterexample' : 'domain exhausted', join(out, 'report.json'));
  return counterexample;
}

const calls = `/**
 * @contract
 * verify: runtime_checked
 * ensure result >= 0n
 */
function checked(x: bigint): bigint {
  if (x < 0n) throw new Error('negative');
  return x;
}
/**
 * @contract
 * verify: proved
 * ensure result >= 0n
 */
function viaChecked(x: bigint): bigint { return checked(x); }
/**
 * @contract
 * verify: proved
 * ensure result >= 0n
 */
function needsTwoSteps(x: bigint): bigint { return viaChecked(x); }
/**
 * @contract
 * verify: unsafe_proved
 * ensure result >= 0n
 * modifies none
 * raises none
 * reason: native binding guarantees nonnegative values
 */
function nativeValue(x: bigint): bigint { return nativeBinding(x); }
declare function nativeBinding(x: bigint): bigint;
/**
 * @contract
 * verify: proved
 * ensure result >= 0n
 */
function viaNative(x: bigint): bigint { return nativeValue(x); }
/**
 * @contract
 * verify: proved
 * ensure result >= 0n
 */
function usesNative(x: bigint): bigint { return viaNative(x); }
`;

function checkChain(data, names, policies, level) {
  const groups = names.map((name) => ensures(data, name));
  for (const [i, group] of groups.entries()) {
    for (const row of group) {
      assert.deepEqual([row.effective_level, row.policy_result], [level, policies[i]], row.symbol);
      assert.ok(row.completion && row.scope && row.predicate.includes('result >= 0n'));
      if (i > 0) {
        // Both the explicit >= 0 and the inferred !(result < 0) are valid
        // summaries. Verify the particular certificate actually used.
        const deps = row.dependencies.map((id) => data.ids.get(id));
        assert.equal(deps.length, 1, row.symbol);
        const [dep] = deps;
        assert.equal(dep.symbol, `${data.source}::${names[i - 1]}`);
        if (dep.judgment === 'implicit_postcondition') {
          assert.equal(names[i - 1], 'checked');
          assert.equal(dep.predicate, 'implicit ensure not((result < 0))');
          const guards = dep.dependencies.map((id) => data.ids.get(id));
          assert.deepEqual(
            guards.map((g) => [g.symbol, g.judgment, g.own_level]),
            [[dep.symbol, 'exit_guard', 'runtime_checked']],
          );
        } else assert.ok(groups[i - 1].includes(dep));
      }
    }
  }
  return groups.at(-1);
}

async function checkMutantGraph() {
  const mutant = join(scratch, 'mutant-propagation');
  write(join(mutant, policyFile), policy);
  // Keep direct trust, but drop a path already inherited by the child.
  write(
    join(mutant, indexFile),
    replaceOnce(
      index,
      'of child.risk_paths ?? []',
      'of (child.risk_paths ?? []).filter(path => path.claims.length === 1)',
    ),
  );
  const failure = await checkGraphs('mutant-propagation', mutant, [indexFile, policyFile]);
  assert.deepEqual(failure?.chain, ['root', 'mid', 'leaf']);
}

const policies = [
    ['implementation', undefined],
    ['mutant-budget', 'withinBudget', 'return actual + budget >= target;', 'return actual + budget > target;'],
    ['mutant-trust', 'carriesTrust', 'return direct || inherited;', 'return direct;'],
];
async function checkPolicyVariant([name, broken, before, after]) {
    const cwd = broken ? join(scratch, name) : root;
    const text = broken ? replaceOnce(policy, before, after) : policy;
    if (broken) write(join(cwd, policyFile), text);
    const data = await check(name, cwd, policyFile);
    checkPolicy(data, broken);
    await checkRuntime(cwd, text, broken);
    console.log(`${name} verified in ${join(data.out, 'report.json')}`);
  }
async function checkComposition() {
  write(join(scratch, 'calls.ts'), calls);
  const data = await check('composition', scratch, 'calls.ts');
  const low = checkChain(
    data,
    ['checked', 'viaChecked', 'needsTwoSteps'],
    ['satisfied', 'unmet', 'unmet'],
    'runtime_checked',
  );
  for (const row of low) assert.deepEqual(row.risk_paths, []);
  const high = checkChain(
    data,
    ['nativeValue', 'viaNative', 'usesNative'],
    ['satisfied', 'satisfied', 'satisfied'],
    'proved',
  );
  for (const row of high) {
    assert.ok(row.risk_paths.length);
    for (const path of row.risk_paths) {
      assert.deepEqual(
        path.claims.map((id) => data.ids.get(id).symbol),
        ['usesNative', 'viaNative', 'nativeValue'].map((name) => `calls.ts::${name}`),
      );
      const scope = path.trusted_scope;
      assert.equal(scope.audit_status, 'unaudited');
      assert.equal(scope.symbol, 'calls.ts::nativeValue');
      assert.match(scope.digest, /^[0-9a-f]{64}$/);
      assert.equal(scope.reason, 'native binding guarantees nonnegative values');
      assert.ok(scope.contract.includes('result >= 0n'));
      assert.equal(scope.loc.file, 'calls.ts');
    }
    replay(data, row, 'unsat');
  }
  console.log(`composition verified in ${join(data.out, 'report.json')}`);
}

try {
  write(configFile, JSON.stringify({ max_downgrade: 1, trust: 'allow' }));
  await parallel([
    async () => assert.equal(await checkGraphs('finalizer', root, ['src']), null),
    checkMutantGraph,
    checkComposition,
    ...policies.map(variant => () => checkPolicyVariant(variant)),
  ]);
} finally {
  const target = realpathSync(scratch);
  assert.equal(target, scratch);
  assert.equal(dirname(target), realpathSync(tmpdir()));
  rmSync(target, { recursive: true });
}
