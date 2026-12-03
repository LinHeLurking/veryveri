import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaults } from '../dist/config.js';
import { archive } from '../dist/report.js';
import { collectTypescript } from '../dist/properties/typescript.js';
import { analyzeLean, replayLeanArchive } from '../dist/properties/lean/index.js';
import { checkLeanSource, toolchain } from '../dist/properties/lean/runner.js';

const sample = () => collectTypescript(resolve('examples/properties/ts/ids.test.ts'));
const context = dir => ({ config: { ...defaults, timeoutMs: 30000 }, sources: new Map(), artifact: archive(dir).artifact });
const temp = () => mkdtempSync(join(tmpdir(), 'veryveri-lean-'));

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
