import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
function check(t, files) {
  const cwd = mkdtempSync(join(tmpdir(), 'vv-property-diagnostics-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(cwd, name), source);
  const run = spawnSync(process.execPath, [cli, 'test', '.', '--out', 'out'], { cwd, encoding: 'utf8' });
  assert.ok([0, 1].includes(run.status), run.error?.message ?? run.stderr);
  return JSON.parse(readFileSync(join(cwd, 'out/report.json'), 'utf8')).evidence;
}

const unknown = (rows, symbol) => {
  const matches = rows.filter(row => row.symbol === symbol);
  assert.ok(matches.length && matches.every(row => row.effective_level === null), symbol);
  const row = matches.find(row => row.judgment === 'symbolic_goal');
  assert.ok(row, `${symbol}: ${matches.map(row => row.judgment)}`);
  return row;
};
for (const [language, file, header, bodies, global, shared, local] of [
  ['TypeScript', 'mixed.test.ts', "import { v } from 'veryveri';", `
v.property('valid', (x: bigint) => { v.ensure(x === x); });
v.property('unsupported', (x: bigint) => { v.ensure(String(x) === '1'); });`, 'console.log(0);', /module initialization/i, /Unresolved production call/i],
  ['Python', 'mixed.verify.py', 'from veryveri import v', `
@v.property('valid')
def valid(x: int):
    v.ensure(x == x)
@v.property('unsupported')
def unsupported(x: int):
    v.ensure(str(x) == '1')`, 'print(0)', /executable module/i, /unsupported builtin operation/i],
]) {
  test(`${language} CLI proves a valid sibling beside an unsupported assertion`, t => {
    const rows = check(t, { [file]: header + '\n' + bodies });
    assert.ok(rows.some(row => row.symbol === 'valid' && row.effective_level === 'proved'));
    const unresolved = unknown(rows, 'unsupported');
    assert.match(unresolved.stop_reason, /translation/i);
    assert.ok(unresolved.coverage_trace.some(frame => local.test(frame.reason)));
  });
  test(`${language} CLI retains a shared initialization blocker alongside local diagnostics`, t => {
    const rows = check(t, { [file]: [header, global, bodies].join('\n') });
    for (const symbol of ['valid', 'unsupported']) {
      const unresolved = unknown(rows, symbol);
      assert.match(unresolved.stop_reason, /translation/i);
      assert.ok(unresolved.coverage_trace.some(frame => shared.test(frame.reason) && frame.loc.line === 2));
      assert.equal(unresolved.coverage_trace.some(frame => local.test(frame.reason)), symbol === 'unsupported');
    }
  });
}

test('transitive calls retain their implementation gaps while unrelated translated assertions can reach a backend', t => {
  const rows = check(t, {
    'linked.test.ts': `import { v } from 'veryveri';
import { forward } from './helper.js';
v.property('caller', (x: bigint) => { v.ensure(forward(x) === x); });
v.property('false sibling', (x: bigint) => { v.ensure(x !== x); });
v.property('valid sibling', (xs: bigint[]) => { v.ensure(true); });`,
    'helper.ts': `function broken(x: bigint): bigint { console.log(x); return x; }
export function forward(x: bigint): bigint { return broken(x); }`,
  });
  assert.ok(unknown(rows, 'caller').coverage_trace.some(frame => frame.loc.file.endsWith('/helper.ts')));
  const failed = rows.find(row => row.symbol === 'false sibling');
  assert.equal(failed?.judgment, 'lean_property');
  assert.equal(failed.policy_result, 'unknown');
  assert.ok(failed.coverage_gaps.length);
  assert.ok(rows.some(row => row.symbol === 'valid sibling' && row.judgment === 'lean_property' && row.effective_level === 'proved'));
});

test('independent valid properties still link when two entries reach an unsupported cycle from different calls', t => {
  const rows = check(t, {
    'cycle.ts': `export function a(x: bigint): bigint { return b(x); }
export function b(x: bigint): bigint { return a(x); }`,
    ...Object.fromEntries(['a', 'b'].map(name => [`${name}.test.ts`, `import { v } from 'veryveri';
import { ${name} } from './cycle.js';
v.property('valid ${name}', (x: bigint) => { v.ensure(x === x); });
v.property('recursive ${name}', (x: bigint) => { v.ensure(${name}(x) === x); });`])),
  });
  for (const name of ['a', 'b']) {
    assert.ok(rows.some(row => row.symbol === `valid ${name}` && row.effective_level === 'proved'));
    assert.ok(unknown(rows, `recursive ${name}`).coverage_trace.some(frame => /recursive/i.test(frame.reason)));
  }
});

test('host type errors, unresolved imports, module bindings and registration options remain shared blockers', t => {
  const ts = "import { v } from 'veryveri';\n";
  const py = 'from veryveri import v\n';
  const cases = [
    ['type.test.ts', ts + "v.property('bad type', () => { const x: string = 1; v.ensure(true); });", /TS2322/],
    ['option.test.ts', ts + "v.property('TS options', () => { v.ensure(true); }, {examples: []});", /registration options/i],
    ['option.verify.py', py + "@v.property('Python options', examples=[])\ndef option():\n    v.ensure(True)", /registration option/i],
    ['annotation.verify.py', py + "@v.property('bad annotation')\ndef annotation(x: Missing):\n    v.ensure(True)", /type annotation/],
    ['binding.verify.py', py + 'def other(x: int) -> int: return x\ndef other(x: int) -> int: return x', /shadowed binding other/],
    ['import.verify.py', py + 'import absent', /unresolved static local import/],
  ];
  const files = Object.fromEntries(cases.map(([file, code]) => [file, code + '\n' + (file.endsWith('.ts')
    ? `v.property('${file}', (x: bigint) => { v.ensure(x === x); });`
    : `@v.property('${file}')\ndef valid(x: int):\n    v.ensure(x == x)`)]));
  const rows = check(t, files);
  for (const [symbol, , reason] of cases) assert.ok(unknown(rows, symbol).coverage_trace.some(frame => reason.test(frame.reason)), symbol);
});

test('a Python generator property cannot prove even an assertion preceding yield', t => {
  const rows = check(t, { 'generator.verify.py': `from veryveri import v
@v.property('generator')
def generator():
    v.ensure(True)
    yield 1
@v.property('normal')
def normal():
    v.ensure(True)` });
  assert.ok(unknown(rows, 'generator').coverage_trace.some(frame => /generator/.test(frame.reason)));
  assert.ok(rows.some(row => row.symbol === 'normal' && row.effective_level === 'proved'));
});
