import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { defaults } from '../dist/config.js';
import { analyzeTemporal, collectTemporal } from '../dist/properties/temporal/index.js';

const dir = 'examples/properties/models/';
async function check(entry, changes = {}, options = {}) {
  const artifacts = new Map();
  const sources = new Map(
    Object.entries(changes).map(([file, edit]) => {
      const path = dir + file;
      return [path, edit(readFileSync(path, 'utf8'))];
    }),
  );
  const ctx = {
    sources,
    config: { ...defaults, ...options },
    artifact(name, contents) {
      const path = `${artifacts.size}/${name}`;
      artifacts.set(path, contents);
      return path;
    },
  };
  const program = collectTemporal(dir + entry, ctx);
  if (!program) return null;
  const rows = await analyzeTemporal(JSON.parse(JSON.stringify(program)), { ...ctx, sources: new Map() });
  assert.equal(rows.length, 1);
  const [row] = rows;
  const manifest = JSON.parse(artifacts.get(row.backend_artifact));
  const model = JSON.parse(artifacts.get(manifest.model_ir));
  for (const [file, ref] of Object.entries(model.sources)) {
    assert.equal(artifacts.get(ref.artifact), sources.get(file));
  }
  if (row.policy_result !== 'unknown') {
    assert.match(row.tool_versions.TLC, /^\d+\.\d+/);
    const log = artifacts.get(manifest.output);
    assert.match(log, /TLC2 Version/);
    // Parallel JVMs must resolve their standard library in the run's private directory.
    const workdir = log.match(/^Parsing file (.+)\/Machine\.tla$/m)?.[1];
    assert.ok(workdir && log.includes(`Parsing file ${workdir}/Integers.tla`));
    for (const loc of row.source_map) assert.equal(model.sources[loc.file].sha256, loc.version);
    assert.equal(model.functions.length, model.model.operations.length);
    for (const f of model.functions) assert.ok(f.body.length && f.loc.version);
  }
  return { row, model, sources, tla: artifacts.get(manifest.specification) };
}

test('Python model binds actual enqueue and finish, and TLC distinguishes two liveness failures', async () => {
  const req = 'request.verify.py';
  const fair = await check(req);
  assert.equal(fair.row.own_level, 'bounded_proved');
  assert.ok(fair.row.explored_states_or_depth.tlc.distinct >= 3);
  assert.match(fair.tla, /WF_node\(Action1\)/);
  assert.doesNotMatch(fair.tla, /WF_node\(Action0\)/);
  for (const [change, queued] of [
    [{ [req]: (s) => s.replace('    v.weak_fair(finish_op)\n', '') }, true],
    [{ 'request.py': (s) => s.replace('        s.queued = True\n', '') }, false],
  ]) {
    const { row, tla } = await check(req, change);
    assert.equal(row.policy_result, 'violated');
    assert.equal(tla.includes('WF_node(Action1)'), !queued);
    const { cycle, loop_start, trace } = row.counterexample;
    assert.deepEqual(cycle[0], cycle.at(-1));
    assert.deepEqual(cycle[0], trace[loop_start]);
    assert.ok(cycle.every((s) => s.state.accepted && !s.state.done && s.state.queued === queued));
    assert.ok(
      trace.some((s) => s.operation?.endsWith('request.py::accept') && s.source.file === dir + 'request.py'),
    );
  }
});

test('TypeScript transfer exposes its actual debit line; declaring it atomic restores conservation', async () => {
  const file = 'transfer.verify.ts';
  const { row, sources } = await check(file);
  assert.equal(row.policy_result, 'violated');
  const step = row.counterexample.trace.at(-1);
  assert.deepEqual(step.state, { debit: 0, credit: 0 });
  assert.match(sources.get(step.source.file).split('\n')[step.source.line - 1], /s\.debit = s\.debit - 1n/);
  const atomic = await check('atomic_transfer.verify.ts');
  assert.equal(atomic.row.own_level, 'bounded_proved');
  assert.ok(
    atomic.row.assumptions.some((s) => s.includes('atomic operation') && s.endsWith('transfer.ts::transfer')),
  );
});

test('TLC model registration rejects rebound, fabricated and dynamic bindings', async () => {
  for (const [file, changes] of [
    [
      'request.verify.py',
      { 'request.verify.py': (s) => s.replace('with v.model', 'v = object()\nwith v.model') },
    ],
    ['request.verify.py', { 'request.py': (s) => s + '\naccept = finish\n' }],
    [
      'request.verify.py',
      { 'request.verify.py': (s) => s.replace('from request import', 'from pkg.request import') },
    ],
    [
      'request.verify.py',
      { 'request.verify.py': (s) => s.replace('from request import', 'from .request import') },
    ],
    ['request.verify.py', { 'request.verify.py': (s) => s.replace('queued=False', 'queued=0') }],
    ['request.verify.py', { 'request.verify.py': (s) => s.replace('v.leads_to(', 'v.always(') }],
    [
      'request.verify.py',
      {
        'request.py': (s) =>
          s.replace('s.queued = False', 's.queued = False\n    if False:\n        yield s'),
      },
    ],
    [
      'request.verify.py',
      {
        'request.verify.py': (s) =>
          s.replace('enabled=lambda s: s.queued', 'enabled=lambda s: side_effect(s)'),
      },
    ],
    [
      'request.verify.py',
      { 'request.verify.py': (s) => s.replace('weak_fair(finish_op)', 'weak_fair(forged)') },
    ],
    ['request.verify.py', { 'request.py': (s) => s.replace('s.done = True', 'write_through_helper(s)') }],
    [
      'transfer.verify.ts',
      { 'transfer.ts': (s) => s.replace('export function transfer', 'function transfer') },
    ],
    ['transfer.verify.ts', { 'transfer.ts': (s) => s.replace('debit: bigint;', 'debit: number;') }],
    [
      'transfer.verify.ts',
      { 'transfer.verify.ts': (s) => s + "\nv.property('bad', () => {}, {examples: [[]]});" },
    ],
    [
      'request.verify.py',
      { 'request.verify.py': (s) => s + "\n@v.property('bad', finite=[(0,)])\ndef prop(x: int):\n    v.ensure(x == x)\n" },
    ],
    [
      'transfer.verify.ts',
      {
        'transfer.verify.ts': (s) =>
          s.replace('v.operation(transfer);', 'const transfer = v.operation(transfer);'),
      },
    ],
    [
      'transfer.verify.ts',
      { 'transfer.verify.ts': (s) => s.replace('{ debit: 1n, credit: 0n }', '{ debit: 1, credit: 0 }') },
    ],
    [
      'transfer.verify.ts',
      {
        'transfer.verify.ts': (s) =>
          s.replace('v.operation(transfer);', 'v.operation(transfer); sideEffect();'),
      },
    ],
  ]) {
    const { row, tla } = await check(file, changes);
    assert.equal(row.policy_result, 'unknown', row.symbol);
    assert.equal(row.own_level, null);
    assert.ok(row.coverage_gaps.length);
    assert.equal(tla, undefined);
  }
  for (const file of ['transfer.verify.ts', 'request.verify.py']) {
    assert.equal(await check(file, { [file]: (s) => s.replace('veryveri', 'fakeveri') }), null);
  }
});
