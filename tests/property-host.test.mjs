import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaults } from '../dist/config.js';
import { analyzeHost } from '../dist/properties/host.js';
import { v } from '../dist/runtime/index.js';
import { resolveSourceImport } from '../dist/runtime/source-path.js';
import { collectTypescript } from '../dist/properties/typescript.js';
import { collectPython } from '../dist/properties/python.js';

test('snapshot preserves aliases, cyclic references, frozen arrays and null prototypes', () => {
  const row = Object.assign(Object.create(null), { id: 1n });
  const rows = Object.freeze([row, row]);
  row.rows = rows;
  const before = v.snapshot(rows);
  row.id = 2n;
  assert.equal(before[0].id, 1n);
  assert.equal(before[0], before[1]);
  assert.equal(before[0].rows, before);
  assert.equal(Object.getPrototypeOf(before[0]), null);
  assert.ok(Object.isFrozen(before));
});

test('source-import resolution agrees on explicit files and excludes unsupported fallback paths', (t) => {
  const write = fixture(t);
  const importer = write('entry.ts', '');
  const source = write('module.ts', '');
  write('module.js', '');
  const esm = write('esm.mts', '');
  const tsx = write('view.tsx', '');
  write('types.d.ts', '');
  for (const specifier of ['./module.js', './module.ts', './module']) {
    assert.equal(resolveSourceImport(specifier, importer), source);
  }
  assert.equal(resolveSourceImport('./esm.mjs', importer), esm);
  assert.equal(resolveSourceImport('./view.tsx', importer), tsx);
  for (const specifier of [
    './absent',
    'module',
    './types.d.ts',
    './module?revision',
    './bad%xx',
    './a%2Fb',
  ]) {
    assert.equal(resolveSourceImport(specifier, importer), undefined);
  }
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'veryveri-host-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return (file, contents) => {
    const path = join(root, file);
    writeFileSync(path, contents);
    return path;
  };
}
const ctx = {
  config: defaults,
  sources: new Map(),
  artifact(name, body) {
    JSON.parse(body);
    return name;
  },
};

for (const language of ['typescript', 'python']) {
  const ts = language === 'typescript';
  const collect = ts ? collectTypescript : collectPython;
  test(`${language} host executes snapshots, rejected inputs, independent assertion sites, and fresh mutations`, async (t) => {
    const write = fixture(t);
    const source = ts
      ? `export function pop(rows: bigint[]) { return rows.pop(); }`
      : `def pop(rows: list[int]):\n    return rows.pop()\n`;
    const production = write(ts ? 'operations.ts' : 'operations.py', source);
    const entry = write(
      ts ? 'snapshot.test.ts' : 'snapshot.verify.py',
      ts
        ? `
import { v } from 'veryveri';
import { pop } from './operations.js';
v.property('pop', (rows: bigint[]) => {
  v.require(rows.length > 0);
  const before = v.snapshot(rows);
  const result = pop(rows);
  v.ensure(result === before[before.length - 1]); v.ensure(rows.length === before.length - 1);
}, {finite: [[[]], [[99n]]], examples: [[[4n]]]});
`
        : `
from veryveri import v
from operations import pop
@v.property('pop', finite=[([],), ([99],)], examples=[([4],)])
def prop(rows: list[int]):
    v.require(len(rows) > 0)
    before = v.snapshot(rows)
    result = pop(rows)
    v.ensure(result == before[-1]); v.ensure(len(rows) == len(before) - 1)
`,
    );
    const run = async (opts, context = ctx) => analyzeHost(collect(entry), context, opts);
    const baseline = await run({ mode: 'finite' });
    assert.equal(baseline.length, 2);
    for (const row of baseline) {
      assert.equal(row.own_level, 'bounded_proved', row.stop_reason);
      assert.equal(row.judgment, 'host_finite');
      assert.match(row.bounds.input_sha256, /^[0-9a-f]{64}$/);
      assert.deepEqual(row.explored_states_or_depth, {
        attempted: 2,
        passed: 1,
        rejected: 1,
        failed: 0,
        errors: 0,
        skipped: 0,
      });
    }
    const samples = await run({ mode: 'examples' });
    assert.ok(samples.every((r) => r.own_level === null && r.completion && r.judgment === 'host_examples'));
    const capped = await run({ mode: 'finite' }, { ...ctx, config: { ...defaults, maxStates: 1 } });
    assert.ok(
      capped.every((r) => !r.completion && r.own_level === null && r.stop_reason.includes('case limit')),
    );

    writeFileSync(production, source.replace('return rows.pop()', ts ? 'return 0n' : 'return 0'));
    const [failure, unreached] = await run({ mode: 'finite' });
    assert.equal(failure.policy_result, 'violated', failure.stop_reason);
    assert.deepEqual(failure.counterexample, { inputs: { rows: [ts ? '99' : 99] }, result: false });
    assert.equal(unreached.own_level, null);
    assert.equal(unreached.explored_states_or_depth.skipped, 1);
    assert.equal(unreached.counterexample, null);

    writeFileSync(
      production,
      source.replace(
        'return rows.pop()',
        ts ? 'throw new Error("production failure")' : 'raise ValueError("production failure")',
      ),
    );
    for (const row of await run({ mode: 'finite' })) {
      assert.equal(row.policy_result, 'unknown');
      assert.equal(row.explored_states_or_depth.errors, 1);
      assert.equal(row.explored_states_or_depth.rejected, 1);
      assert.match(row.stop_reason, /production failure/);
    }
  });

  test(`${language} CLI reports nested failures with concrete inputs even if the callback catches the error`, (t) => {
    const write = fixture(t);
    const source = ts
      ? `import { v } from 'veryveri';
v.property('caught', (n: number) => {
  try { v.ensure(n === 0); } catch { return; }
}, {examples: [[7]]});
v.property('conditional', (n: number) => {
  v.ensure(n >= 0);
  if (n > 1) v.ensure(n < 2);
}, {examples: [[7]]});`
      : `from veryveri import v
@v.property('caught', examples=[(7,)])
def caught(n: int):
    try:
        v.ensure(n == 0)
    except AssertionError:
        return
@v.property('conditional', examples=[(7,)])
def conditional(n: int):
    v.ensure(n >= 0)
    if n > 1:
        v.ensure(n < 2)`;
    const entry = write(ts ? 'nested.test.ts' : 'nested.verify.py', source);
    const out = join(entry, '..', 'evidence');
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const run = spawnSync(process.execPath, [cli, 'test', entry, '--mode', 'examples', '--out', out], {
      encoding: 'utf8',
    });
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    const { evidence } = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
    const violations = evidence.filter((r) => r.policy_result === 'violated');
    assert.equal(violations.length, 2);
    for (const row of violations) {
      const line = source.split('\n')[row.source_origin.line - 1];
      assert.match(line, row.symbol === 'caught' ? /v\.ensure\(n ===? 0\)/ : /v\.ensure\(n < 2\)/);
      assert.deepEqual(row.counterexample, { inputs: { n: 7 }, result: false });
      assert.equal(row.source_origin.file, entry);
      assert.ok(row.coverage_gaps.length > 0);
    }
  });

  test(`${language} real duplicate-ID mutant replays the inferred typed input`, async (t) => {
    const write = fixture(t);
    const prefix = new URL(`../examples/properties/${ts ? 'ts' : 'python'}/`, import.meta.url);
    const read = (name) => readFileSync(new URL(name, prefix), 'utf8');
    let entry;
    if (ts) {
      write(
        'ids.ts',
        read('ids.ts').replace('new Set(rows.map(row => row.id)).size === rows.length', 'true'),
      );
      write('delivery.ts', read('delivery.ts'));
      entry = write('ids.test.ts', read('ids.test.ts'));
    } else {
      write('batch.py', read('batch.py').replace("len({row['id'] for row in rows}) == len(rows)", 'True'));
      entry = write('unique_ids.verify.py', read('unique_ids.verify.py'));
    }
    const program = collect(entry);
    const rows = await analyzeHost(program, ctx);
    const witness = rows.find((row) => row.judgment === 'host_replay' && row.policy_result === 'violated');
    assert.deepEqual(witness?.counterexample, {
      inputs: { rows: [{ id: 'duplicate' }, { id: 'duplicate' }] },
      result: false,
    });
    assert.equal(witness.source_origin.file, entry);
  });
}
