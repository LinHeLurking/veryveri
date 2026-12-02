import test, { describe } from 'node:test';
import { availableParallelism } from 'node:os';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defaults } from '../dist/config.js';
import { extract } from '../dist/frontends/index.js';
import { analyzeMachines } from '../dist/machine/index.js';
import { analyzeFunctions } from '../dist/function/index.js';

function context(file, edit = (text) => text, overrides = {}) {
  const path = `examples/machines/${file}`;
  const sources = new Map([[path, edit(readFileSync(path, 'utf8'))]]);
  const artifacts = new Map();
  const ctx = {
    sources,
    config: { ...defaults, ...overrides },
    artifact(name, text) {
      const ref = `${artifacts.size}/${name}`;
      artifacts.set(ref, text);
      return ref;
    }
  };
  return { irs: extract([path], sources), artifacts, ctx, path };
}
async function check(file, edit, overrides) {
  const { irs, artifacts, ctx, path } = context(file, edit, overrides);
  const rows = await analyzeMachines(irs, ctx);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    const manifest = JSON.parse(artifacts.get(row.backend_artifact));
    assert.equal(manifest.property, row.symbol.split('.').at(-1));
    assert.equal(manifest.status, row.policy_result);
    assert.equal(row.source_origin.file, path);
    assert.match(row.source_origin.version, /^[a-f0-9]{64}$/);
    assert.ok(ctx.sources.get(path).split('\n')[row.source_origin.line - 1].includes(manifest.property));
    assert.deepEqual(manifest.bounds.initial, row.bounds.initial);
    if (row.policy_result === 'unknown') continue;
    assert.match(row.tool_versions.TLC, /\d+\.\d+/);
    const mapping = JSON.parse(artifacts.get(manifest.source_map));
    const tla = artifacts.get(manifest.specification);
    const cfg = artifacts.get(manifest.configuration);
    assert.match(tla, /---- MODULE Machine ----/);
    assert.match(cfg, /SPECIFICATION Spec/);
    assert.match(cfg, row.judgment === 'Temporal' ? /PROPERTY Claim/ : /INVARIANT Claim/);
    assert.match(artifacts.get(manifest.output), /TLC2 Version/);
    for (const step of row.counterexample?.trace ?? []) {
      assert.deepEqual(mapping.nodes[step.node - 1].values, step.state);
      assert.equal(step.source.file, path);
      assert.equal(step.source.version, row.source_origin.version);
      assert.deepEqual(mapping.nodes[step.node - 1].observed.loc, step.source);
    }
  }
  return { rows, artifacts, ctx, path };
}

describe('independent machine checks', { concurrency: Math.min(4, availableParallelism()) }, () => {
  test('negative initial balance maps to the initializer and has zero steps', async () => {
    const {
      rows: [row],
      ctx,
      path
    } = await check('initial.py');
    assert.equal(row.policy_result, 'violated');
    assert.equal(row.counterexample.steps, 0);
    const [init] = row.counterexample.trace;
    assert.deepEqual(init.state, { balance: -1 });
    assert.match(ctx.sources.get(path).split('\n')[init.source.line - 1], /init balance = -1/);
  });

  test('forbidden withdrawal is explored and mapped across two source operations', async () => {
    const {
      rows: [row]
    } = await check('ledger.py');
    assert.deepEqual(row.observation_events, ['return']);
    assert.equal(row.counterexample.steps, 2);
    assert.deepEqual(
      row.counterexample.trace.slice(1).map((s) => s.operation.split('::').at(-1)),
      ['close', 'withdraw']
    );
    assert.deepEqual(
      row.counterexample.trace.map((s) => s.state.open),
      [true, false, false]
    );
    assert.equal(row.counterexample.trace.at(-1).event, 'return');
    // A rejection in the source changes the result over the same caller inputs.
    const fixed = await check('ledger.py', (t) =>
      t.replace('    return\n', '    if not s.open:\n        raise ValueError("closed")\n    return\n')
    );
    assert.equal(fixed.rows[0].own_level, 'bounded_proved');
  });

  test('a caller-only precondition maps to the concrete invalid invocation', async () => {
    const { irs, ctx, path } = context('caller.py');
    const row = (await analyzeFunctions(irs, ctx)).find((e) => e.judgment === 'call_precondition');
    assert.equal(row.policy_result, 'violated');
    assert.match(ctx.sources.get(path).split('\n')[row.source_origin.line - 1], /return withdraw\(s\)/);
    assert.match(row.symbol, /close_then_withdraw$/);
    assert.deepEqual(await analyzeMachines(irs, ctx), []);
  });

  test('the transfer is observable between writes and conserves value at its boundaries', async () => {
    const {
      rows: [interior, boundary],
      ctx,
      path
    } = await check('transfer.ts');
    const step = interior.counterexample.trace.at(-1);
    assert.deepEqual(step.state, { left: 0, right: 0 });
    assert.match(ctx.sources.get(path).split('\n')[step.source.line - 1], /s\.debit = s\.debit - 1n/);
    assert.deepEqual(boundary.observation_events, ['entry', 'exit']);
    assert.equal(boundary.own_level, 'bounded_proved');
    assert.equal(boundary.completion, true);
    const {
      rows: [atomic]
    } = await check('atomic_transfer.ts');
    assert.equal(atomic.own_level, 'bounded_proved');
    assert.ok(atomic.assumptions.some((a) => a.includes('atomic operation') && a.endsWith('::transfer')));
  });

  test('task-specific weak fairness proves progress; the same unfair model has a lasso', async () => {
    const fair = await check('request.py');
    const unfair = await check('request.py', (t) => t, { fairness: false });
    const [a] = fair.rows,
      [b] = unfair.rows;
    assert.equal(a.own_level, 'bounded_proved');
    assert.equal(a.completion, true);
    assert.ok(a.explored_states_or_depth.tlc.distinct >= 3);
    const tla = (r, e) => r.artifacts.get(JSON.parse(r.artifacts.get(e.backend_artifact)).specification);
    assert.match(tla(fair, a), /WF_node\(Action1\)/);
    assert.doesNotMatch(tla(fair, a), /WF_node\(Action0\)/);
    assert.doesNotMatch(tla(unfair, b), /WF_/);
    assert.equal(b.policy_result, 'violated');
    const { cycle, trace, loop_start } = b.counterexample;
    assert.deepEqual(cycle[0], trace[loop_start]);
    assert.deepEqual(cycle[0], cycle.at(-1));
    assert.ok(cycle.every((s) => s.state.ready && !s.state.done));
  });

  test('default fairness cannot run a request that never entered the queue', async () => {
    const {
      rows: [row]
    } = await check('missing_enqueue.py');
    assert.equal(row.policy_result, 'violated');
    assert.ok(row.counterexample.cycle.every((s) => s.state.accepted && !s.state.ready && !s.state.done));
    assert.ok(row.assumptions.some((a) => a.includes('weak fairness')));
  });

  test('TLC back edges reconstruct a non-stuttering fair cycle', async () => {
    const {
      rows: [row]
    } = await check('missing_enqueue.py', (source) =>
      source
        .replace(
          'operations: accept, finish',
          'state bit = s.bit\ninit bit = False\noperations: accept, finish, tick'
        )
        .replace('atomic: accept, finish', 'atomic: accept, finish, tick\ntask tick when True')
        .replace('    queued: bool', '    bit: bool\n    queued: bool')
        .concat('\n\ndef tick(s: RequestState) -> None:\n    s.bit = not s.bit\n')
    );
    assert.equal(row.policy_result, 'violated');
    const { cycle } = row.counterexample;
    assert.deepEqual(cycle[0], cycle.at(-1));
    assert.equal(new Set(cycle.map((s) => s.state.bit)).size, 2);
    assert.ok(cycle.some((s) => s.operation?.endsWith('::tick')));
  });

  test('limits, unbound source effects and unsupported formulas give explicit gaps', async () => {
    for (const [config, reason] of [
      [{ maxDepth: 0 }, /depth limit/],
      [{ maxStates: 1 }, /state limit/],
      [{ timeoutMs: 0 }, /timeout/]
    ]) {
      const {
        rows: [row]
      } = await check('request.py', (t) => t, config);
      assert.equal(row.completion, false);
      assert.equal(row.own_level, null);
      assert.match(row.stop_reason, reason);
    }
    const unbound = await check('request.py', (t) =>
      t.concat('\n\ndef reset(s: RequestState) -> None:\n    s.done = False\n')
    );
    assert.match(unbound.rows[0].stop_reason, /unbound state modification.*reset/);
    const syntax = await check('request.py', (t) =>
      t.replace('accepted leads_to done', 'eventually unknown(done)')
    );
    assert.ok(syntax.rows[0].coverage_gaps.length);
    assert.equal(syntax.rows[0].own_level, null);
    const escaped = await check('initial.py', (t) => t.replace('s.balance = 0', 's.balance = 9'));
    assert.match(escaped.rows[0].stop_reason, /balance=9 leaves configured domain/);
    const topLevel = await check('initial.py', (t) => t.concat('\nreset(Account(2))\n'));
    assert.match(topLevel.rows[0].stop_reason, /module scope/);
  });

  test('always and eventually retain finite versus lasso witnesses', async () => {
    const {
      rows: [always, eventually]
    } = await check('initial.py', (t) =>
      t.replace(
        'invariant NonNegative: balance >= 0',
        'temporal Safe: always balance >= 0\ntemporal Progress: eventually balance >= 0'
      )
    );
    assert.equal(always.counterexample.steps, 0);
    assert.equal(always.counterexample.cycle, null);
    assert.ok(eventually.counterexample.cycle.every((step) => step.state.balance < 0));
  });
});

test('TLC unavailability leaves liveness unknown', async () => {
  const original = process.env.VERYVERI_TLC_JAR;
  try {
    process.env.VERYVERI_TLC_JAR = '/nonexistent/veryveri/tlc.jar';
    const {
      rows: [row]
    } = await check('request.py');
    assert.equal(row.policy_result, 'unknown');
    assert.equal(row.own_level, null);
    assert.equal(row.completion, false);
    assert.equal(row.counterexample, null);
    assert.match(row.stop_reason, /TLC/);
  } finally {
    if (original === undefined) delete process.env.VERYVERI_TLC_JAR;
    else process.env.VERYVERI_TLC_JAR = original;
  }
});

test('case selection keeps atomic state changes and source-mapped violations in both languages', async () => {
  const ts = (source) => source.replace('if (s.debit > 0n) {', 'switch (s.debit) { default: break; case 1n:');
  const py = (source) => source.replace('s.open = False', 'match s.open:\n        case True: s.open = False\n        case _: pass');
  const [transfer, ledger] = await Promise.all([check('atomic_transfer.ts', ts), check('ledger.py', py)]);
  assert.equal(transfer.rows[0].policy_result, 'satisfied');
  assert.equal(ledger.rows[0].policy_result, 'violated');
  assert.equal(ledger.rows[0].counterexample.steps, 2);
});
