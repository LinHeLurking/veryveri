import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaults } from '../dist/config.js';
import { archive } from '../dist/report.js';
import { collectTypescript } from '../dist/properties/typescript.js';
import { analyzeTests, collectTests } from '../dist/properties/index.js';
import { analyzeLean, replayLeanArchive } from '../dist/properties/lean/index.js';
import { checkLeanSource, toolchain } from '../dist/properties/lean/runner.js';

const sample = () => collectTypescript(resolve('examples/properties/ts/ids.test.ts'));
const context = (dir, timeoutMs = 30000) => ({ config: { ...defaults, timeoutMs }, sources: new Map(), artifact: archive(dir).artifact });
const temp = () => mkdtempSync(join(tmpdir(), 'veryveri-lean-'));

test('native test entry sends scalar assertions to Lean and retains unsafe source dependencies', async () => {
  const dir = temp();
  const spec = join(dir, 'scalar.test.ts');
  const python = join(dir, 'scalar_test.py');
  writeFileSync(spec, `import { v } from 'veryveri';
v.unsafe_property('enabled', (value: boolean) => { v.ensure(value); });
v.property('uses enabled', (value: boolean) => { v.ensure(value && true); });
v.property('integer addition', (x: bigint) => { v.ensure(x + 1n > x); });`);
  writeFileSync(python, `from veryveri import v
@v.property('integer identity')
def identity(x: int): v.ensure(x == x)
`);
  const ctx = context(dir, 120_000);
  const { rows, diagnostics } = await analyzeTests(collectTests([spec, python], ctx), ctx);
  assert.deepEqual(diagnostics, []);
  assert.equal(rows.length, 4);
  const [declaration, conditional, unsupported, independent] = rows;
  assert.equal(declaration.judgment, 'unsafe_property');
  assert.equal(declaration.own_level, null);
  assert.equal(declaration.trusted_scopes[0].loc.file, spec);
  assert.equal(conditional.own_level, 'proved', conditional.stop_reason);
  assert.deepEqual(conditional.dependencies, [declaration.claim_id]);
  assert.equal(unsupported.own_level, null);
  assert.match(unsupported.stop_reason, /Unsupported Lean operation \+/);
  assert.equal(independent.own_level, 'proved', independent.stop_reason);
  assert.ok(rows.slice(1).every(r => r.judgment === 'lean_property'));
  const replay = await replayLeanArchive(join(dir, independent.backend_result_artifact), undefined, ctx.config.timeoutMs);
  assert.equal(replay.ok, true, replay.reason);
});

test('Lean elaborates a checked callee equality at the resolved argument even with caller listed first', async () => {
  const dir = temp();
  const p = sample();
  p.properties.reverse();
  const rows = await analyzeLean(p, context(dir));
  assert.equal(rows.length, 3);
  rows.forEach(row => assert.equal(row.own_level, 'proved', row.stop_reason));
  const [table, caller, unique] = rows;
  assert.deepEqual(caller.dependencies, [unique.claim_id]);
  assert.deepEqual(table.dependencies, []);
  const path = join(dir, caller.backend_result_artifact);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.calls.length, 1);
  assert.equal(saved.calls[0].substitution[0].parameter, 'rows');
  assert.match(saved.calls[0].loc.file, /delivery\.ts$/);
  assert.match(saved.calls[0].symbol, /uniqueIds/);
  assert.match(saved.source, /rw \[vvClaim\d+ x0\]/);
  const withoutApplication = saved.source.replace(/  rw \[vvClaim\d+ x0\]\n/, '').split('#print axioms')[0];
  assert.equal((await checkLeanSource(withoutApplication, saved.theorem, 30000)).ok, false);
  assert.equal(saved.inputs.toolchain, toolchain);
  assert.ok(saved.source.endsWith(`#print axioms ${saved.theorem}\n`));
  assert.deepEqual(saved.result.axioms, (await replayLeanArchive(path, p, 30000, true)).axioms);
  const edited = structuredClone(p);
  edited.sources[Object.keys(p.sources)[0]] += '\n';
  assert.match((await replayLeanArchive(path, edited)).reason, /digest mismatch/);
  saved.calls[0].arguments[0] = 'irrelevant';
  const tampered = join(dir, 'tampered.json');
  writeFileSync(tampered, JSON.stringify(saved));
  assert.equal((await replayLeanArchive(tampered)).ok, false);
});

test('mutation under the same resolved symbol cannot yield the uniqueness or caller theorem', async () => {
  const p = sample();
  const f = p.functions.find(f => f.name === 'uniqueIds');
  f.body = [{ kind: 'return', loc: f.loc, expr: { op: 'bool', args: [], value: true, loc: f.loc } }];
  const rows = await analyzeLean(p, context(temp()));
  for (const row of rows.slice(0, 2)) {
    assert.equal(row.own_level, null);
    assert.equal(row.completion, false);
    assert.deepEqual(row.dependencies, []);
    assert.match(row.stop_reason, /Lean did not check/);
  }
  assert.equal(rows[2].own_level, 'proved');
});

test('impossible preconditions and previously failed ensure sites cannot vacuously prove a later assertion', async () => {
  const p = sample();
  const { params, loc } = p.properties[0];
  const truth = value => ({ op: 'bool', value, args: [], loc });
  p.properties = ['require', 'ensure'].map(kind => ({ name: `after ${kind}`, loc, params, steps: [
    { kind, expr: truth(false), loc }, { kind: 'ensure', expr: truth(true), loc },
  ] }));
  const rows = await analyzeLean(p, context(temp()));
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.own_level === null));
});

test('quantified record predicates retain lexical bindings and prove list duality in Lean', async () => {
  const dir = temp();
  const file = join(dir, 'predicates.test.ts');
  writeFileSync(file, `import {v} from 'veryveri';
type Row = {id: string, active: boolean};
function allMatch(rows: Row[], target: string) {
  return rows.every(row => row.id === target && row.active);
}
v.property('all match', (rows: Row[], target: string) => {
  v.ensure(allMatch(rows, target) === !rows.some(other => !(other.id === target && other.active)));
});
v.property('nested', (rows: Row[], candidates: Row[]) => {
  v.ensure(rows.every(row => candidates.some(other => other.id === row.id)) ===
    !rows.some(row => candidates.every(other => other.id !== row.id)));
});
v.property('not equivalent', (rows: Row[], target: string) => {
  v.ensure(rows.every(row => row.id === target) === !rows.some(row => row.id === target));
});
v.property('literal fields', (rows: { score: bigint, id: string }[]) => {
  v.ensure(rows.every(row => row.score >= 1n || row.id === '🌍') ===
    !rows.some(row => !(row.score >= 1n || row.id === '🌍')));
});`);
  const p = collectTypescript(file);
  assert.deepEqual(p.diagnostics, []);
  const every = p.functions.find(fn => fn.name === 'allMatch').body[0].expr;
  assert.deepEqual([every.op, every.args[1].op, every.args[1].value], ['every', 'binder', 'row']);
  assert.equal(every.args[1].loc.line, 4);
  const [dual, nested, wrong, literals] = await analyzeLean(p, context(dir));
  for (const row of [dual, nested, literals]) assert.equal(row.own_level, 'proved', row.stop_reason);
  assert.ok(dual.source_map.some(loc => loc.file === file && loc.line === 4 && loc.column === every.args[1].loc.column));
  const archive = join(dir, nested.backend_result_artifact);
  const saved = JSON.parse(readFileSync(archive, 'utf8'));
  assert.match(saved.source, /List\.all x0 \(fun row0 => \(List\.any x1 \(fun row1 =>/);
  assert.equal((await replayLeanArchive(archive, p, 30000, true)).ok, true);
  assert.equal(wrong.own_level, null);
  assert.match(wrong.stop_reason, /Lean did not check/);
});

test('effectful, indexed, filtered, shadowed and block predicates cannot derive a Lean proof', async () => {
  const dir = temp();
  const file = join(dir, 'unsupported.test.ts');
  const cases = [
    "rows.every(row => { return row.id === target; })",
    "rows.some((row, index) => index === 0)",
    "rows.filter(row => row.active).every(row => row.active)",
    "rows.every(row => rows.some(row => row.active))",
    "rows.some(row => (row.id = target) === target)",
    "rows.some(row => mutate(row))",
  ];
  writeFileSync(file, `import {v} from 'veryveri';
type Row = {id: string, active: boolean};
function mutate(row: Row) { row.active = true; return true; }
${cases.map((e, i) => `v.property('unsupported ${i}', (rows: Row[], target: string) => { v.ensure(${e}); });`).join('\n')}`);
  const p = collectTypescript(file);
  const byLine = new Map(p.diagnostics.map(d => [d.loc.line, d.message]));
  for (const [line, pattern] of [[4, /block callback/], [5, /single-parameter arrow/], [6, /filter/],
    [7, /shadowed/], [8, /operator '='/], [3, /effect/]]) assert.match(byLine.get(line), pattern);
  assert.deepEqual(await analyzeLean(p, context(dir)), []);
});

test('kernel axiom reports reject transitive user axioms and unfinished declarations', async () => {
  const banned = await checkLeanSource('axiom foreignFact : False\ntheorem indirect : False := foreignFact\ntheorem observed : False := indirect', 'observed', 30000);
  assert.equal(banned.ok, false);
  assert.deepEqual(banned.axioms, ['foreignFact']);
  assert.match(banned.output, /'observed' depends on axioms: \[foreignFact\]/);
  const unfinished = await checkLeanSource('theorem ignoredHole : True := by sorry\ntheorem observed : True := True.intro', 'observed', 30000);
  assert.equal(unfinished.ok, false);
  assert.match(unfinished.reason, /unfinished/);
  assert.equal((await checkLeanSource('theorem observed : True := True.intro', 'observed', 0)).ok, false);
});
