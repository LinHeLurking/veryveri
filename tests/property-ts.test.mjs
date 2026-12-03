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

test('unsafe registrations bind imported scalar declarations without executing their module', (t) => {
  const dir = temporaryFixture(t);
  const file = path.join(dir, 'external.test.ts');
  const stub = path.join(dir, 'vendor.d.ts');
  const declaration = 'export declare function adjust(value: bigint): bigint;';
  writeFileSync(stub, declaration);
  writeFileSync(path.join(dir, 'vendor.js'), "throw new Error('never execute');");
  writeFileSync(file, `import { v as vv } from 'veryveri';
import { adjust as score } from './vendor.js';
function caller(value: bigint) { return score(value); }
vv.unsafe_property('contract', (x: bigint) => { vv.ensure(score(x) === x); });
vv.property('consumer', (x: bigint) => { vv.ensure(caller(x) === x); });`);
  const p = collectTypescript(file);
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(p.properties.map(v => v.unsafe), [true, undefined]);
  assert.equal(p.externalModules[0].loc.line, 2);
  assert.equal(p.externalModules[0].declaration, stub);
  assert.equal(p.sources[stub], declaration);
  assert.equal(p.sources[path.join(dir, 'vendor.js')], undefined);
  const fn = p.functions.find(f => f.effect === 'external');
  assert.deepEqual(fn.body, []);
  assert.equal(fn.symbol, stub + '::adjust');
  assert.equal(fn.returns.kind, 'Int');
  assert.equal(fn.params[0].type.kind, 'Int');
  assert.equal(p.properties[0].steps[0].expr.args[0].value, fn.symbol);
  assert.equal(functionResult(p, 'caller').value, fn.symbol);
  writeFileSync(stub, declaration + '\nexport declare function adjust(value: string): string;');
  assert.ok(collectTypescript(file).diagnostics.some(d => /non-overloaded/.test(d.message)));
});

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
    "import './effect.js';\nimport 'node:crypto';\n" + readFileSync(entry, 'utf8').replace('rows.slice(i + 1)', 'rows.slice(i + 2)'),
  );
  const effect = path.join(dir, 'effect.ts');
  writeFileSync(effect, 'Array.prototype.map = function () { return []; };\n');
  const p = collectTypescript(entry);
  assert.equal(p.sources[effect], readFileSync(effect, 'utf8'));
  assert.ok(p.diagnostics.some((d) => d.loc.file === effect && /effect/.test(d.message)));
  assert.ok(p.diagnostics.some((d) => d.loc.file === entry && d.message === "Unmodeled module 'node:crypto'"));
  assert.ok(p.diagnostics.some((d) => d.loc.file === entry && /pairwise/.test(d.message)));
  assert.equal(p.functions.find((f) => f.name === 'uniqueIds').effect, 'unknown');
  assert.equal(p.properties[0].steps[0].kind, 'unsupported');
});

test('finalizer reports both unmodeled parameter schemas and each rejected predicate at its source', () => {
  const entry = path.resolve('examples/properties/evidence/finalizer.test.ts');
  const p = collectTypescript(entry);
  const textAt = ({ file, line, column, endLine, endColumn }) => {
    const lines = p.sources[file].split('\n').slice(line - 1, endLine);
    lines[lines.length - 1] = lines.at(-1).slice(0, endColumn - 1);
    lines[0] = lines[0].slice(column - 1);
    return lines.join('\n');
  };
  const expectations = [
    ['===', /every.*Evidence\[\].*===.*string.*string/],
    ['{', /every.*Evidence\[\].*block/],
    ['violated', /binding violated: string\[\].*filter.*Evidence\[\]/],
    ['null', /null literal.*===.*Level \| null.*null/],
  ];
  assert.equal(p.properties.length, expectations.length);
  for (const [i, property] of p.properties.entries()) {
    const issues = property.steps.filter(s => s.kind === 'unsupported');
    const rows = issues.find(s => textAt(s.loc) === 'Evidence[]');
    assert.match(rows?.reason ?? '', /rows: Evidence\[\]/);
    for (const field of ['source_origin.version', 'own_level', 'effective_level', 'max_downgrade',
      'policy_reasons', 'dependency_scopes', 'risk_paths', 'trusted_scopes[].loc.version',
      'source_map[].version', 'coverage_trace', 'backend_artifact', 'backend_result_artifact']) {
      assert.ok(rows.reason.includes(`rows[].${field}: `), field);
    }
    assert.match(rows.reason, /own_level: Level \| null/);
    for (const field of ['bounds', 'counterexample', 'explored_states_or_depth']) {
      assert.ok(rows.reason.includes(`rows[].${field}: unknown`), field);
    }
    assert.match(rows.reason, /tool_versions: Record<string, string>/);
    assert.doesNotMatch(rows.reason, /rows\[\]\.(target_level|policy_result):/);
    const config = issues.find(s => textAt(s.loc) === 'Config');
    assert.match(config?.reason ?? '', /config: Config/);
    assert.match(config.reason, /config.bounds: \[number, number\] \(tuple\)/);
    assert.match(config.reason, /config.audits: Record<string, string>/);
    assert.match(config.reason, /config.targets: Record<.* \| undefined/);
    const predicate = property.steps.find(s => s.kind === 'ensure').expr;
    assert.equal(predicate.op, 'unsupported');
    assert.equal(textAt(predicate.loc), expectations[i][0]);
    assert.match(predicate.value, expectations[i][1]);
    assert.ok(!issues.some(s => s.reason.includes('node:crypto')));
  }
  assert.ok(p.diagnostics.some(d => textAt(d.loc) === 'filter' && /filter.*Evidence\[\]/.test(d.message)));
  const production = p.functions.find(f => f.name === 'finalizeEvidence');
  assert.equal(production.effect, 'unknown');
  assert.ok(production.body.some(s => textAt(s.loc) === 'Config' && s.reason.includes('config.audits')));
});

test('unsupported operators report the token and checked operand types', (t) => {
  const entry = path.join(temporaryFixture(t), 'ops.test.ts');
  writeFileSync(entry, `import { v } from 'veryveri';
  v.property('remainder', (x: bigint) => { v.ensure(x % 2n === 0n); });
  v.property('identity', (xs: bigint[]) => { v.ensure(xs === xs); });
  v.property('complement', (x: bigint) => { v.ensure(~x === x); });`);
  const p = collectTypescript(entry);
  const expected = [['%', /%.*bigint.*2n/], ['===', /===.*bigint\[\].*bigint\[\]/], ['~', /~.*bigint/]];
  for (const [i, [token, pattern]] of expected.entries()) {
    const { expr } = p.properties[i].steps.at(-1);
    assert.equal(expr.op, 'unsupported');
    assert.match(expr.value, pattern);
    assert.equal(p.sources[entry].split('\n')[expr.loc.line - 1].slice(expr.loc.column - 1, expr.loc.endColumn - 1), token);
  }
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

test('property registration rejects both literal and computed input options at their source', (t) => {
  const entry = path.join(temporaryFixture(t), 'options.test.ts');
  writeFileSync(entry, `import {v} from 'veryveri';
v.property('a', (x: bigint) => { v.ensure(x === x); }, {finite: [[0n]]});
v.property('b', (x: bigint) => { v.ensure(x === x); }, {examples: (() => { throw Error('executed'); })()});`);
  const p = collectTypescript(entry);
  const issues = p.diagnostics.filter(d => d.message.includes('Remove the third argument'));
  assert.deepEqual(issues.map(d => [d.loc.file, d.loc.line]), [[entry, 2], [entry, 3]]);
  assert.ok(p.properties.every(prop => prop.steps[0].kind === 'unsupported'));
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
