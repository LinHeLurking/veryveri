import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaults } from '../dist/config.js';
import { archive } from '../dist/report.js';
import { assertionGoals } from '../dist/properties/ir.js';
import { analyzeLean, replayLeanArchive } from '../dist/properties/lean/index.js';
import { collectTypescript } from '../dist/properties/typescript.js';
import { unsafePropertyEvidence } from '../dist/properties/unsafe.js';

function fixture(t, source) {
  const dir = mkdtempSync(join(tmpdir(), 'vv-lean-unsafe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, 'premises.test.ts');
  writeFileSync(entry, `import { v } from 'veryveri';\ntype Row = { active: boolean };\n${source}`);
  const program = collectTypescript(entry);
  assert.deepEqual(program.diagnostics, []);
  const ctx = { config: { ...defaults, timeoutMs: 30000 }, sources: new Map(), artifact: archive(dir).artifact };
  return { dir, program, ctx };
}

test('Lean replays a local unsafe parameter, records the matching claim and isolates other assertions', async t => {
  const { dir, program, ctx } = fixture(t, `
v.unsafe_property('some active', (rows: Row[]) => { v.ensure(rows.some(row => row.active)); });
v.unsafe_property('all active', (rows: Row[]) => { v.ensure(rows.every(row => row.active)); });
v.property('consumer', (xs: Row[]) => { v.ensure(xs.some(item => item.active) && true); });
v.property('independent', (xs: Row[]) => { v.ensure(xs.some(item => item.active) === xs.some(item => item.active)); });
v.property('unreachable', (xs: Row[]) => { v.require(false); v.ensure(xs.some(item => item.active)); });`);
  const [conditional, independent, unreachable] = await analyzeLean(program, ctx);
  const assumed = program.properties[0];
  const dep = unsafePropertyEvidence(program, assumed, assertionGoals(assumed)[0]);
  assert.equal(conditional.own_level, 'proved', conditional.stop_reason);
  assert.deepEqual(conditional.dependencies, [dep.claim_id]);
  assert.equal(independent.own_level, 'proved', independent.stop_reason);
  assert.deepEqual(independent.dependencies, []);
  assert.equal(unreachable.own_level, null);
  assert.deepEqual(unreachable.dependencies, []);
  const saved = join(dir, conditional.backend_result_artifact);
  const doc = JSON.parse(readFileSync(saved, 'utf8'));
  assert.equal(doc.unsafe_premise.claim, dep.claim_id);
  assert.match(doc.theorem_statement, /\(u0 : \(\(List\.any/);
  assert.doesNotMatch(doc.source, /^axiom /m);
  assert.equal((await replayLeanArchive(saved, program, 30000, true)).ok, true);
  const changed = structuredClone(program);
  delete changed.properties[0].unsafe;
  assert.equal((await replayLeanArchive(saved, changed)).ok, false);
  doc.unsafe_premise.claim = 'unrelated';
  const tampered = join(dir, 'changed.json');
  writeFileSync(tampered, JSON.stringify(doc));
  assert.equal((await replayLeanArchive(tampered)).ok, false);
});

test('Lean proves a conjunction from two distinct source premises and replays both bindings', async t => {
  const { dir, program, ctx } = fixture(t, `
v.unsafe_property('some active', (xs: Row[], enabled: boolean) => { v.require(!enabled); v.ensure(xs.some(row => row.active)); });
v.unsafe_property('some inactive', (xs: Row[], enabled: boolean) => { v.ensure(xs.some(row => !row.active)); });
v.unsafe_property('redundant', (xs: Row[], enabled: boolean) => { v.ensure(true); });
v.property('both', (rows: Row[], flag: boolean) => {
  v.require(!flag);
  v.ensure(rows.some(item => item.active) && rows.some(item => !item.active) && true);
});`);
  const [both] = await analyzeLean(program, ctx);
  const claims = program.properties.slice(0, 2).map(p => unsafePropertyEvidence(program, p, assertionGoals(p)[0]).claim_id);
  assert.equal(both.own_level, 'proved', both.stop_reason);
  assert.deepEqual(both.dependencies, claims);
  assert.deepEqual(Object.keys(both.dependency_scopes), claims);
  for (const loc of program.properties.slice(0, 2).map(p => assertionGoals(p)[0].loc))
    assert.ok(both.applicability.includes(`${loc.file}:${loc.line}:${loc.column}`));
  const saved = join(dir, both.backend_result_artifact);
  const doc = JSON.parse(readFileSync(saved, 'utf8'));
  assert.deepEqual(doc.unsafe_premises.map(p => p.claim), claims);
  assert.deepEqual(doc.unsafe_premises.map(p => p.guards), [[0], []]);
  assert.deepEqual(doc.unsafe_premises.map(p => p.loc), program.properties.slice(0, 2).map(p => assertionGoals(p)[0].loc));
  const [reachable, conditional] = doc.theorem_statement.split(`theorem ${doc.theorem} `);
  assert.match(reachable, /_reachable : ∃/);
  assert.doesNotMatch(reachable, /\bu\d+\b/);
  assert.match(conditional, /\(u0 : .* → .*\(u1 : /);
  assert.equal((await replayLeanArchive(saved, program, 30000, true)).ok, true);
  const tampered = join(dir, 'tampered.json');
  doc.unsafe_premises[1].claim = claims[0];
  writeFileSync(tampered, JSON.stringify(doc));
  assert.equal((await replayLeanArchive(tampered)).ok, false);
});

test('Lean requires each guarded unsafe premise at the same inputs and proves reachability independently', async t => {
  const { dir, program, ctx } = fixture(t, `
v.unsafe_property('guarded', (rows: Row[], enabled: boolean) => { v.require(!enabled); v.ensure(rows.some(row => row.active)); });
v.property('same guard', (xs: Row[], flag: boolean) => { v.require(!flag); v.ensure(xs.some(item => item.active)); });
v.property('missing guard', (xs: Row[], flag: boolean) => { v.ensure(xs.some(item => item.active)); });
v.property('false guard', (xs: Row[], flag: boolean) => { v.require(!flag); v.require(false); v.ensure(xs.some(item => item.active)); });`);
  const [covered, missing, impossible] = await analyzeLean(program, ctx);
  assert.equal(covered.own_level, 'proved', covered.stop_reason);
  assert.equal(covered.dependencies.length, 1);
  assert.ok([missing, impossible].every(row => row.own_level === null && !row.dependencies.length));
  const saved = join(dir, covered.backend_result_artifact);
  const doc = JSON.parse(readFileSync(saved, 'utf8'));
  const [reachable, conditional] = doc.theorem_statement.split(`theorem ${doc.theorem} `);
  assert.match(reachable, /_reachable : ∃/);
  assert.doesNotMatch(reachable, /\bu0\b/);
  assert.match(conditional, /\(u0 : .* → /);
  assert.deepEqual(doc.unsafe_premise.guards, [0]);
  assert.equal((await replayLeanArchive(saved)).ok, true);
});
