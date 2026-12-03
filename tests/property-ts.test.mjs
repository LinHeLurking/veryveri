import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectTypescript } from '../dist/properties/typescript.js';

const examples = path.resolve('examples/properties/ts');
function temporaryFixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'vv-native-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(examples, dir, { recursive: true });
  return dir;
}
function functionResult(p, name) {
  return p.functions.find((f) => f.name === name).body.at(-1).expr;
}

test('typed native imports bind calls to their definitions, including calls inside delivery', () => {
  const p = collectTypescript(path.join(examples, 'ids.test.ts'));
  assert.deepEqual(p.diagnostics, []);
  assert.equal(p.entry, path.join(examples, 'ids.test.ts'));
  for (const name of ['ids.test.ts', 'ids.ts', 'delivery.ts']) {
    const file = path.join(examples, name);
    assert.equal(p.sources[file], readFileSync(file, 'utf8'));
  }
  const unique = functionResult(p, 'uniqueIds');
  assert.deepEqual(
    [
      unique.op,
      unique.args[0].op,
      unique.args[0].args[0].op,
      unique.args[0].args[0].args[0].op,
      unique.args[1].op,
    ],
    ['==', 'cardinality', 'toSet', 'project', 'length'],
  );
  assert.equal(unique.args[0].args[0].args[0].value, 'id');
  assert.equal(unique.loc.file, path.join(examples, 'ids.ts'));
  assert.equal(functionResult(p, 'pairwiseDistinct').op, 'nodup');
  assert.equal(functionResult(p, 'deliver').args[0].value, path.join(examples, 'ids.ts') + '::uniqueIds');
  assert.equal(functionResult(p, 'tableRows').value, 'id');
  const goal = p.properties[0];
  assert.deepEqual(
    goal.steps.map((s) => s.kind),
    ['snapshot', 'let', 'ensure'],
  );
  assert.deepEqual(goal.params[0].type.items[0].fields.id, { kind: 'String' });
  assert.equal(goal.steps[1].expr.value, path.join(examples, 'ids.ts') + '::uniqueIds');
  assert.equal(goal.steps[2].expr.args[1].args[0].value, 'before');
});

test('fixed test source sees indexed IDs, positional Map keys, and ignored validation', (t) => {
  const dir = temporaryFixture(t);
  const file = path.join(dir, 'ids.ts');
  const deliver = path.join(dir, 'delivery.ts');
  const fixedTest = path.join(dir, 'ids.test.ts');
  const original = readFileSync(file, 'utf8');
  writeFileSync(
    file,
    original
      .replace('row => row.id', '(row,i) => `${i}:${row.id}`')
      .replace('row => [row.id, row]', '(row,i) => [i, row]'),
  );
  writeFileSync(
    deliver,
    readFileSync(deliver, 'utf8').replace(
      'return uniqueIds(rows) ? rows : [];',
      'const valid = uniqueIds(rows);\n  return rows;',
    ),
  );
  const mutant = collectTypescript(fixedTest);
  assert.deepEqual(mutant.diagnostics, []);
  assert.equal(functionResult(mutant, 'uniqueIds').args[0].args[0].args[0].op, 'indexed');
  assert.equal(functionResult(mutant, 'tableRows').op, 'tableValues');
  assert.equal(functionResult(mutant, 'tableRows').value, undefined);
  assert.equal(functionResult(mutant, 'deliver').op, 'var');
  assert.equal(mutant.sources[file], readFileSync(file, 'utf8'));
  assert.equal(mutant.sources[fixedTest], readFileSync(path.join(examples, 'ids.test.ts'), 'utf8'));
});

test('aliased and namespace imports track the actual source declaration through re-exports', (t) => {
  const dir = temporaryFixture(t);
  writeFileSync(path.join(dir, 'api.ts'), "export {increment as bump} from './scalar.js';\n");
  const entry = path.join(dir, 'aliased.test.ts');
  writeFileSync(
    entry,
    `import {v as verify} from 'veryveri';
import * as api from './api.js';
verify.property('guarded', (x:bigint) => {
  verify.require(x >= 0n);
  verify.ensure(api.bump(x) > x);
});`,
  );
  const p = collectTypescript(entry);
  assert.deepEqual(p.diagnostics, []);
  const fn = p.functions.find((f) => f.name === 'increment');
  assert.equal(p.properties[0].steps[1].expr.args[0].value, fn.symbol);
  assert.equal(fn.body[0].kind, 'if');
  assert.equal(fn.body[0].expr.op, '<');
  assert.equal(fn.body[0].body[0].kind, 'raise');
  assert.equal(fn.body[0].body[0].reason, 'RangeError');
  assert.equal(fn.body[1].expr.op, '+');
  assert.equal(fn.body[1].expr.args[1].type.kind, 'Int');
});

test('shadowed constructor, incorrect pair predicate and ambient effects cannot become proofs', (t) => {
  const dir = temporaryFixture(t);
  const file = path.join(dir, 'ids.ts');
  const entry = path.join(dir, 'ids.test.ts');
  writeFileSync(
    file,
    readFileSync(file, 'utf8').replace(
      '  return new Set',
      '  const Set = class { constructor(_keys: string[]) {} size = 0; };\n  return new Set',
    ),
  );
  writeFileSync(
    entry,
    "import './effect.js';\n" + readFileSync(entry, 'utf8').replace('rows.slice(i + 1)', 'rows.slice(i + 2)'),
  );
  const effect = path.join(dir, 'effect.ts');
  writeFileSync(effect, 'Array.prototype.map = function () { return []; };\n');
  const p = collectTypescript(entry);
  assert.equal(p.sources[effect], readFileSync(effect, 'utf8'));
  assert.ok(p.diagnostics.some((d) => d.loc.file === effect && /effect/.test(d.message)));
  assert.ok(p.diagnostics.some((d) => d.loc.file === entry && /pairwise/.test(d.message)));
  assert.equal(p.functions.find((f) => f.name === 'uniqueIds').effect, 'unknown');
  assert.equal(p.properties[0].steps[0].kind, 'unsupported');
});

test('local Set and Map construction retain eager observations and reject subsequent mutations', (t) => {
  const dir = temporaryFixture(t);
  const file = path.join(dir, 'ids.ts');
  const entry = path.join(dir, 'ids.test.ts');
  const source = readFileSync(file, 'utf8')
    .replace(
      'return new Set(rows.map(row => row.id)).size',
      'const ids = new Set(rows.map(row => row.id));\n  return ids.size',
    )
    .replace(
      'return Array.from(new Map(rows.map(row => [row.id, row] as const)).values());',
      'const table = new Map(rows.map(row => [row.id,row] as const));\n  return [...table.values()];',
    );
  writeFileSync(file, source);
  const p = collectTypescript(entry);
  assert.deepEqual(p.diagnostics, []);
  const set = p.functions.find((f) => f.name === 'uniqueIds').body;
  assert.equal(set[0].expr.op, 'cardinality');
  assert.equal(set[1].expr.args[0].value, 'ids');
  const table = p.functions.find((f) => f.name === 'tableRows').body;
  assert.equal(table[0].expr.op, 'tableValues');
  assert.equal(table[1].expr.value, 'table');
  writeFileSync(
    file,
    source
      .replace('return ids.size', 'ids.clear();\n  return ids.size')
      .replace('return [...table.values()]', 'const alias = table;\n  return [...alias.values()]'),
  );
  const unsafe = collectTypescript(entry);
  assert.ok(unsafe.diagnostics.length >= 2);
  assert.ok(
    unsafe.functions
      .filter((f) => ['uniqueIds', 'tableRows'].includes(f.name))
      .every((f) => f.effect === 'unknown'),
  );
});

test('compiler-only directory resolution and detached registration cannot create a symbolic goal', (t) => {
  const dir = temporaryFixture(t);
  const entry = path.join(dir, 'detached.test.ts');
  mkdirSync(path.join(dir, 'nested'));
  writeFileSync(path.join(dir, 'nested/index.ts'), 'export function answer(): boolean { return true; }');
  writeFileSync(
    entry,
    `import {v} from 'veryveri';
import { answer } from './nested';
const register = v.property;
register('detached', () => { v.ensure(answer()); });`,
  );
  const p = collectTypescript(entry);
  assert.equal(p.properties.length, 0);
  assert.ok(p.diagnostics.some((d) => d.message.includes('Unmodeled module')));
  assert.ok(p.diagnostics.some((d) => d.message.includes('initialization or effect')));
});

test('property operations must bind the runtime import and plain record keys', (t) => {
  const dir = temporaryFixture(t);
  const entry = path.join(dir, 'wrong.test.ts');
  writeFileSync(
    entry,
    `import {v} from 'veryveri';
const fake = {ensure(b: boolean) {}};
v.property('shadow', (v: {n:bigint}) => { fake.ensure(v.n > 0n); });
v.property('effects', (x:bigint) => { v.ensure((console.log(x), true)); });`,
  );
  const p = collectTypescript(entry);
  assert.equal(p.properties[0].steps.filter((s) => s.kind === 'ensure').length, 0);
  assert.ok(p.diagnostics.some((d) => d.message.includes('no bound v.ensure')));
  assert.equal(p.properties[1].steps.at(-1).expr.op, 'unsupported');
});
