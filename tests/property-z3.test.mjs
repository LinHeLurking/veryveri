import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { defaults } from '../dist/config.js';
import { finalizeEvidence } from '../dist/evidence/index.js';
import { collectPython } from '../dist/properties/python.js';
import { collectTypescript } from '../dist/properties/typescript.js';
import { analyzeZ3 } from '../dist/properties/z3.js';

async function check(program, config = {}) {
  assert.deepEqual(program.diagnostics, []);
  const artifacts = new Map();
  const settings = { ...defaults, ...config };
  const rows = await analyzeZ3(program, { config: settings, sources: new Map(Object.entries(program.sources)),
    artifact(name, text) { const key = `${artifacts.size}/${name}`; artifacts.set(key, text); return key; } });
  return { rows: finalizeEvidence(rows, settings), artifacts };
}

const production = `def increment(x: int) -> int:
    return x + 1

def forwarded(x: int) -> int:
    return increment(x + 1)

def guarded(x: int) -> int:
    assert x >= 0
    return x

def branched(x: int) -> int:
    if guarded(x) < 0:
        return -1
    return 1
`;
const specification = `from veryveri import v
from arithmetic import increment, forwarded, guarded, branched

@v.property('bounded increment')
def bounded(value: int):
    v.require(0 <= value <= 10)
    result = increment(value)
    v.ensure(result == value + 1)

@v.property('inside')
def inside(value: int):
    v.require(value == 9)
    v.ensure(forwarded(value) == value + 2)

@v.property('outside')
def outside(value: int):
    v.require(value == 10)
    v.ensure(forwarded(value) == value + 2)

@v.property('mixed')
def mixed(value: int):
    v.ensure(forwarded(value) == value + 2)

@v.property('runtime')
def runtime(value: int):
    result = guarded(value)
    v.ensure(result >= 0)
    v.ensure(result == value)

@v.property('branch after guard')
def branch_after_guard(value: int):
    v.ensure(branched(value) == 1)

@v.property('no legal input')
def no_legal_input(value: int):
    v.require(value < value)
    v.ensure(False)

@v.property('no normal return')
def no_return(value: int):
    v.require(value < 0)
    v.ensure(guarded(value) == value)
`;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'veryveri-z3-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'arithmetic.py');
  const file = join(directory, 'arithmetic.verify.py');
  writeFileSync(source, production);
  writeFileSync(file, specification);
  return { source, file };
}

const findRows = (rows, name, judgment) => rows.filter(r => r.symbol === name && r.judgment === judgment);

test('source calls match argument-adjusted domains and keep runtime and exceptional exits separate', async t => {
  const { source, file } = fixture(t);
  const { rows, artifacts } = await check(collectPython(file));
  const [child] = findRows(rows, 'bounded increment', 'property_assertion');
  for (const [name, expected] of [['inside', 'in-domain'], ['outside', 'out-of-domain'], ['mixed', 'mixed-domain']]) {
    const [match] = findRows(rows, name, 'call_scope');
    assert.ok(match.predicate.includes(expected), match.predicate);
    const [proof] = findRows(rows, name, 'property_assertion');
    assert.ok(proof.own_level);
    assert.equal(proof.dependencies.includes(child.claim_id), name === 'inside');
    if (name === 'inside') assert.equal(proof.dependency_scopes[child.claim_id].covered, true);
    assert.ok(proof.source_map.some(loc => loc.file === source));
    assert.ok(artifacts.get(proof.backend_artifact).includes('(check-sat)'));
    assert.equal(JSON.parse(artifacts.get(proof.backend_result_artifact)).status, 'unsat');
    assert.equal(JSON.parse(artifacts.get(proof.explored_states_or_depth.reachability_result)).status, 'sat');
  }
  const runtime = findRows(rows, 'runtime', 'property_assertion');
  assert.deepEqual(runtime.map(r => r.effective_level), ['runtime_checked', 'proved']);
  assert.ok(findRows(rows, 'branch after guard', 'property_path_excluded').some(r => r.effective_level === 'runtime_checked'));
  const exceptions = findRows(rows, 'runtime', 'property_exception');
  assert.equal(exceptions.length, 2);
  assert.ok(exceptions.every(e => e.stop_reason === 'AssertionError' && e.explored_states_or_depth.witness.value < 0));
  assert.ok(findRows(rows, 'no legal input', 'property_precondition_unsatisfiable').length);
  assert.ok(findRows(rows, 'no normal return', 'property_vacuity').length);
  assert.equal(findRows(rows, 'no normal return', 'property_assertion').length, 0);

  const optimized = await check(collectPython(file), { asserts: false });
  assert.ok(findRows(optimized.rows, 'runtime', 'property_assertion').some(r => r.counterexample?.inputs.value < 0));
  assert.equal(findRows(optimized.rows, 'runtime', 'property_exception').length, 0);

  writeFileSync(source, production.replace('return increment(x + 1)', 'increment(x + 1)\n    return x'));
  const mutant = await check(collectPython(file));
  assert.equal(findRows(mutant.rows, 'bounded increment', 'property_assertion')[0].effective_level, 'bounded_proved');
  assert.equal(findRows(mutant.rows, 'inside', 'property_assertion')[0].counterexample.inputs.value, 9);
});

test('linked native summaries resolve when the caller file sorts before its child specification', async t => {
  const { file } = fixture(t);
  const directory = dirname(file);
  const header = specification.slice(0, specification.indexOf('@v.property'));
  const split = specification.indexOf("@v.property('inside')");
  const caller = join(directory, 'a_caller.verify.py');
  const child = join(directory, 'z_child.verify.py');
  writeFileSync(caller, header + specification.slice(split));
  writeFileSync(child, specification.slice(0, split));
  const first = collectPython(caller), last = collectPython(child);
  const linked = { ...first, properties: [...first.properties, ...last.properties], sources: { ...first.sources, ...last.sources },
    functions: [...new Map([...first.functions, ...last.functions].map(f => [f.symbol, f])).values()] };
  const { rows } = await check(linked);
  const proof = findRows(rows, 'inside', 'property_assertion')[0];
  const dependency = findRows(rows, 'bounded increment', 'property_assertion')[0];
  assert.equal(dependency.source_origin.file, child);
  assert.equal(proof.source_origin.file, caller);
  assert.ok(proof.dependencies.includes(dependency.claim_id));
});

test('TypeScript bigint scalar properties and zero-timeout gaps use the shared function solver', async () => {
  const program = collectTypescript('examples/properties/ts/scalar.test.ts');
  const { rows } = await check(program);
  const normal = findRows(rows, 'increment increases its input', 'property_assertion');
  assert.ok(normal.length && normal.every(r => r.effective_level === 'proved'));
  const timed = await check(program, { timeoutMs: 0 });
  assert.ok(timed.rows.some(r => r.judgment === 'property_gap' && r.coverage_gaps.some(g => /timeout/.test(g))));
  assert.ok(timed.rows.every(r => !r.own_level));
});
