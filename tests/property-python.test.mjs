import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { collectPython } from '../dist/properties/python.js';

const examples = resolve('examples/properties/python');
const read = path => readFileSync(path, 'utf8');
function fixture(t, files, entry = 'spec.py') {
  const dir = mkdtempSync(join(tmpdir(), 'veryveri-python-props-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return { collect: () => collectPython(join(dir, entry)), dir };
}
const definition = (program, name) => program.functions.find(fn => fn.name === name);
const ops = expr => [expr.op, ...expr.args.flatMap(ops)];

test('unsafe registrations bind a Python stub statically through module and named import aliases', (t) => {
  const stub = 'def adjust(value: int) -> int: ...\n';
  const { collect, dir } = fixture(t, {
    'vendor.pyi': stub, 'vendor.py': 'raise RuntimeError("never execute")\n',
    'spec.py': `from veryveri import v as vv
import vendor as service
from vendor import adjust as score
def caller(x: int) -> int: return service.adjust(x)
@vv.unsafe_property('contract')
def law(x: int): vv.ensure(score(x) == x)
@vv.property('consumer')
def check(x: int): vv.ensure(caller(x) == x)
`,
  });
  const p = collect();
  assert.deepEqual(p.diagnostics, []);
  const file = join(dir, 'vendor.pyi');
  assert.equal(p.sources[file], stub);
  assert.equal(p.sources[join(dir, 'vendor.py')], undefined);
  assert.deepEqual(p.externalModules.map(m => [m.declaration, m.loc.line]), [[file, 2], [file, 3]]);
  assert.deepEqual(p.properties.map(v => v.unsafe), [true, undefined]);
  const fn = definition(p, 'adjust');
  assert.deepEqual([fn.effect, fn.returns.kind, fn.params[0].type.kind, fn.body], ['external', 'Int', 'Int', []]);
  assert.equal(fn.symbol, file + '::adjust');
  assert.equal(p.properties[0].steps[0].expr.args[0].value, fn.symbol);
  assert.equal(definition(p, 'caller').body[0].expr.value, fn.symbol);
  writeFileSync(file, 'def adjust(value: int) -> int: return value\n');
  assert.ok(collect().diagnostics.some(d => /ellipsis body/.test(d.message)));
});

test('Python properties capture the real imported implementation, observation sites and independent predicate', () => {
  const file = join(examples, 'unique_ids.verify.py');
  const prod = join(examples, 'batch.py');
  const program = collectPython(file);
  assert.deepEqual(program.diagnostics, []);
  assert.deepEqual(program.sources, { [file]: read(file), [prod]: read(prod) });
  const fn = definition(program, 'unique_ids');
  assert.equal(fn.loc.file, prod);
  assert.equal(fn.loc.version, createHash('sha256').update(read(prod)).digest('hex'));
  assert.deepEqual(ops(fn.body[0].expr), ['==', 'cardinality', 'toSet', 'project', 'var', 'length', 'var']);
  const { params, steps } = program.properties[0];
  assert.deepEqual(params[0].type.items[0].fields, { id: { kind: 'String' } });
  assert.deepEqual(steps.map(s => s.kind), ['snapshot', 'let', 'let', 'ensure']);
  assert.equal(steps[1].expr.value, fn.symbol);
  assert.deepEqual(ops(steps[2].expr), ['nodup', 'project', 'var']);
  assert.equal(steps[2].expr.args[0].args[0].value, 'before');
  assert.deepEqual(steps[3].expr.args.map(e => e.value), ['result', 'distinct']);
});

test('typed dictionary and frozen dataclass field access retain their Python semantics', t => {
  const code = read(join(examples, 'batch.py'))
    .replace('from typing import TypedDict', 'from dataclasses import dataclass')
    .replace('class Row(TypedDict):', '@dataclass(frozen=True)\nclass Row:')
    .replaceAll("row['id']", 'row.id');
  const spec = read(join(examples, 'unique_ids.verify.py')).replaceAll("['id']", '.id');
  const f = fixture(t, { 'batch.py': code, 'spec.py': spec });
  const p = f.collect();
  assert.deepEqual(p.diagnostics, []);
  assert.equal(p.properties[0].params[0].type.items[0].mutable, false);
  assert.equal(definition(p, 'table_values').body[0].expr.value, 'id');
  assert.equal(p.properties[0].steps[2].expr.op, 'nodup');
  writeFileSync(join(f.dir, 'batch.py'), code.replace('row.id', "row['id']"));
  assert.equal(definition(f.collect(), 'unique_ids').effect, 'unknown');
});

test('changing bound keys or the caller changes the IR from the actual module snapshot', t => {
  const prod = read(join(examples, 'batch.py'));
  const f = fixture(t, { 'batch.py': prod, 'spec.py': read(join(examples, 'caller.verify.py')) });
  const before = f.collect();
  const key = p => definition(p, 'table_values').body[0].expr;
  assert.equal(key(before).op, 'tableValues');
  assert.equal(key(before).value, 'id');
  const caller = definition(before, 'deliver');
  assert.equal(caller.body[0].kind, 'if');
  assert.equal(caller.body[0].expr.value, definition(before, 'unique_ids').symbol);
  assert.equal(caller.body[1].expr.op, 'sequence');
  assert.equal(before.properties[0].steps[0].expr.value, caller.symbol);
  const mutated = prod.replace("{row['id'] for row in rows}", "{(i, row['id']) for i, row in enumerate(rows)}")
    .replace("{row['id']: row for row in rows}", '{i: row for i, row in enumerate(rows)}')
    .replace('if unique_ids(rows):\n        return rows\n    return []', 'unique_ids(rows)\n    return rows');
  writeFileSync(join(f.dir, 'batch.py'), mutated);
  const after = f.collect();
  assert.deepEqual(after.diagnostics, []);
  assert.ok(after.functions.every(fn => fn.effect === 'pure'));
  assert.equal(after.sources[join(f.dir, 'batch.py')], mutated);
  assert.notEqual(caller.loc.version, definition(after, 'deliver').loc.version);
  assert.equal(key(after).op, 'tableValues');
  assert.equal(Object.hasOwn(key(after), 'value'), false);
  assert.ok(ops(definition(after, 'unique_ids').body[0].expr).includes('indexed'));
  assert.deepEqual(definition(after, 'deliver').body.map(s => s.kind), ['expr', 'return']);
});

test('aliases and package-relative imports resolve transitively and pin package initializers', t => {
  const f = fixture(t, {
    'pkg/__init__.py': '',
    'pkg/impl.py': 'def step(x: int) -> int:\r\n    return x + 1\r\n',
    'pkg/wrapper.py': 'from .impl import step as bump\ndef call(x: int) -> int:\n    return bump(x)\n',
    'pkg/spec.py': 'from veryveri import v as check\nfrom . import wrapper as w\n@check.property("scalar")\ndef case(x: int):\n    check.ensure(w.call(x) > x)\n',
  }, 'pkg/spec.py');
  const p = f.collect();
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(Object.keys(p.sources).sort(), ['__init__', 'impl', 'spec', 'wrapper'].map(n => join(f.dir, 'pkg', n + '.py')));
  assert.equal(p.sources[join(f.dir, 'pkg', 'impl.py')], read(join(f.dir, 'pkg', 'impl.py')));
  assert.equal(definition(p, 'call').body[0].expr.value, definition(p, 'step').symbol);
  assert.equal(p.properties[0].steps[0].expr.args[0].value, definition(p, 'call').symbol);
});

const source = (pre, body) => `from veryveri import v\n${pre}\n@v.property('p')\ndef prop(x: int):\n    ${body}\n`;
test('shadowing respects the whole compiler scope, including unreachable later assignments and pattern captures', t => {
  for (const bind of ['len = 1', 'match x:\n        case len: pass']) {
    const p = fixture(t, { 'spec.py': source('', 'v.ensure(len([x]) > 0)\n    ' + bind) }).collect();
    assert.equal(p.properties[0].steps[0].expr.op, 'unsupported');
  }
  const p = fixture(t, { 'spec.py': source('', 'v.ensure(x == x)\n    v = x') }).collect();
  assert.ok(p.properties[0].steps.every(s => s.kind === 'unsupported'));
  assert.ok(p.diagnostics.length);
});

test('collection diagnoses import cycles, external imports, counterfeit markers and module effects without running them', t => {
  for (const [files, message] of [
    [{ 'spec.py': source('import a', 'v.ensure(x == x)'), 'a.py': 'import b', 'b.py': 'import a' }, /cyclic/],
    [{ 'spec.py': source('import missing', 'v.ensure(x == x)') }, /unresolved static local import/],
    [{ 'spec.py': source('import sys', 'v.ensure(x == x)'), 'sys.py': '' }, /standard library binding/],
    [{ 'spec.py': source('from pkg import target\nimport pkg.target as other', 'v.ensure(x == x)'),
      'pkg/__init__.py': 'def target(x: int) -> int:\n    return x', 'pkg/target.py': '' }, /shadows package binding/],
    [{ 'spec.py': source('from lib import helper', 'v.ensure(helper(x) == x)'), 'lib.py': 'def helper(x: int) -> int:\n    return x', 'lib.pyc': '' }, /compiled module candidate/],
    [{ 'spec.py': source('', 'v.ensure(x == x)'), 'veryveri.py': 'v = None' }, /local shadow/],
    [{ 'spec.py': source('from pkg import probe', 'v.ensure(x == x)'), 'pkg.py': "open(__file__ + '.executed', 'w')\ndef probe(x: int) -> int:\n    return x" }, /executable module statement/],
  ]) {
    const f = fixture(t, files);
    assert.match(f.collect().diagnostics.map(d => d.message).join('\n'), message);
    assert.equal(existsSync(join(f.dir, 'pkg.py.executed')), false);
  }
});

test('rejects unsupported production effects and altered pair predicates without dropping the assertion location', t => {
  const spec = read(join(examples, 'table.verify.py')).replace('range(i + 1,', 'range(i + 2,');
  const prod = read(join(examples, 'batch.py')).replace('    return list({', '    rows.pop()\n    return list({');
  const p = fixture(t, { 'spec.py': spec, 'batch.py': prod }).collect();
  const fn = definition(p, 'table_values');
  assert.equal(fn.effect, 'unknown');
  assert.equal(fn.body[0].kind, 'unsupported');
  const ensure = p.properties[0].steps.at(-1);
  assert.equal(ensure.kind, 'ensure');
  assert.equal(ensure.loc.line, 8);
  assert.equal(ensure.expr.op, 'unsupported');
});

test('recursive or effectful dependencies prevent a pure caller summary', t => {
  const pre = `def impure(x: int) -> int:\n    print(x)\n    return x\ndef transit(x: int) -> int:\n    return impure(x)\ndef recurse(x: int) -> int:\n    return recurse(x)`;
  const p = fixture(t, { 'spec.py': source(pre, 'v.ensure(transit(x) == recurse(x))') }).collect();
  assert.deepEqual(p.diagnostics, []);
  assert.ok(p.functions.every(fn => fn.effect === 'unknown'));
});

test('scalar steps preserve observation order, normal exits, guards and Python mixed comparison chains', t => {
  const p = collectPython(join(examples, 'scalar.verify.py'));
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(p.properties[0].steps.map(s => s.kind), ['require', 'snapshot', 'let', 'ensure', 'ensure']);
  const guards = `def checked(x: int) -> int:\n    assert x > -5, 'bad input'\n    if x < 0:\n        raise ValueError('negative')\n    return x\n\ndef reject(x: int) -> int:\n    raise ValueError\n`;
  const g = fixture(t, { 'spec.py': source(guards, 'v.ensure(0 <= (checked(x) < 2) <= 1)') }).collect();
  assert.deepEqual(g.diagnostics, []);
  assert.deepEqual(definition(g, 'checked').body.map(s => s.kind), ['assert', 'if', 'return']);
  assert.equal(definition(g, 'checked').body[1].body[0].reason, 'ValueError');
  assert.deepEqual(definition(g, 'reject').body.map(s => s.kind), ['raise']);
  assert.equal(g.properties[0].steps[0].expr.op, 'compareChain');
});

test('removed registration options are diagnosed at their source without evaluating expressions', t => {
  const f = fixture(t, { 'spec.py': `from veryveri import v
@v.property('p', examples=[(0,)], finite=open(__file__ + '.executed', 'w'))
def prop(x: int):
    v.ensure(x == x)
` });
  const p = f.collect();
  assert.deepEqual(p.diagnostics.map(d => [d.loc.line, d.message]), [
    [2, 'Unsupported property registration option examples. Use @v.property(name).'],
    [2, 'Unsupported property registration option finite. Use @v.property(name).'],
  ]);
  assert.equal(existsSync(join(f.dir, 'spec.py.executed')), false);
});

test('generator property bodies retain their assertion location and diagnostic', t => {
  const p = fixture(t, { 'spec.py': source('', 'v.ensure(x == x)\n    yield x') }).collect();
  assert.deepEqual(p.properties[0].steps.map(s => s.kind), ['ensure', 'unsupported']);
  assert.match(p.diagnostics.map(d => d.message).join('\n'), /do not execute synchronously/);
});
