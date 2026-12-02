import assert from 'node:assert/strict';
import test from 'node:test';
import { defaults } from '../dist/config.js';
import { extract } from '../dist/frontends/index.js';
import { analyzeFunctions } from '../dist/function/index.js';
import { finalizeEvidence } from '../dist/evidence/index.js';

async function check(source, options = {}) {
  const sources = new Map([['case.py', source]]);
  const queries = new Map();
  const ctx = {
    config: { ...defaults, ...options },
    sources,
    artifact: (name, text) => {
      const key = `${queries.size}-${name}`;
      queries.set(key, text);
      return key;
    },
  };
  const rows = finalizeEvidence(await analyzeFunctions(extract(['case.py'], sources), ctx), ctx.config);
  return {
    rows,
    queries,
    of: (symbol, judgment) => rows.filter((r) => r.symbol === `case.py::${symbol}` && r.judgment === judgment),
  };
}
const valid = (row) => row.own_level !== null && row.completion;

test('callers selecting the arithmetic path do not inherit trust from a sibling path', async () => {
  const run = await check(`def external(n: int) -> int:
    """
    @contract
    verify: unsafe_proved
    ensure result >= 0
    reason: signed interface
    modifies none
    raises none
    """
    return opaque(n)

def pick(n: int) -> int:
    """
    @contract
    ensure result >= 0
    """
    if n >= 0:
        return n
    return external(n)

def local(n: int) -> int:
    """
    @contract
    require n >= 0
    ensure result >= 0
    """
    return pick(n)
`);
  assert.ok(run.of('pick', 'normal_postcondition').some((row) => row.trusted_scopes.length));
  const local = run.of('local', 'normal_postcondition');
  assert.ok(local.length && local.every((row) => valid(row) && row.trusted_scopes.length === 0));
});

test('SMT counterexamples retain their operation, observation and solver artifacts', async () => {
  const run = await check(`def checked(n: int, d: int) -> int:
    """
    @contract
    verify: runtime_checked
    ensure result >= 0
    """
    if d != 0 and n // d >= 5:
        return 5
    value = n // d
    assert value >= 0
    return value
`);
  const domains = run.of('checked', 'division_domain');
  assert.ok(domains.some((r) => r.source_origin.line === 7 && valid(r)));
  const bad = domains.find((r) => r.policy_result === 'violated');
  assert.equal(bad.source_origin.line, 9);
  assert.equal(bad.counterexample.inputs.d, 0);
  assert.match(run.queries.get(bad.backend_artifact), /\(check-sat\)/);
  assert.match(bad.tool_versions.z3, /^\d+\./);
  assert.ok(run.of('checked', 'exit_guard').some((r) => r.own_level === 'runtime_checked'));
});

test('finally runs on a rejection, including when a finally return replaces the rejection', async () => {
  const run = await check(`from dataclasses import dataclass
@dataclass
class Wallet:
    balance: int

def cleanup(w: Wallet) -> int:
    """
    @contract
    require w.balance >= 0 else reject
    ensure w.balance == old(w.balance) on reject
    """
    if w.balance < 0:
        try:
            raise ValueError()
        finally:
            w.balance = 0
    return w.balance

def overrides(n: int) -> int:
    """
    @contract
    require n >= 0 else reject
    """
    try:
        raise ValueError()
    finally:
        return n
`);
  assert.ok(run.of('cleanup', 'rejection').every(valid));
  assert.ok(
    run
      .of('cleanup', 'reject_postcondition')
      .some((r) => r.policy_result === 'violated' && r.counterexample.inputs['w.balance'] < 0),
  );
  assert.ok(
    run
      .of('overrides', 'rejection')
      .some((r) => r.policy_result === 'violated' && r.counterexample.inputs.n < 0),
  );
  assert.equal(run.of('overrides', 'never').length, 0);
});

test('scalar old snapshot supports exit guard, late entry checks and mutable aliases do not', async () => {
  const run = await check(`from dataclasses import dataclass
@dataclass
class Wallet:
    balance: int

def guarded(w: Wallet, n: int) -> int:
    """
    @contract
    verify: runtime_checked
    require n >= 0
    ensure w.balance >= old(w.balance)
    """
    saved = w.balance
    delta = n + 1
    assert n >= 0
    w.balance = w.balance + delta
    assert w.balance >= saved
    return w.balance
`);
  assert.ok(run.of('guarded', 'entry_guard').some((r) => r.policy_result === 'unmet'));
  assert.ok(run.of('guarded', 'exit_guard').some((r) => r.own_level === 'runtime_checked'));
});

test('bounded proof does not escape through an intermediate caller', async () => {
  const run = await check(`def identity(x: int) -> int:
    """
    @contract
    verify: bounded_proved
    bounds: x=0..100
    ensure result == x
    """
    return x

def wrapped(x: int) -> int:
    """
    @contract
    ensure result == x
    """
    return identity(x)

def outside() -> int:
    """
    @contract
    ensure result == 101
    """
    return wrapped(101)
`);
  const mid = run.of('wrapped', 'normal_postcondition');
  assert.ok(mid.some((r) => r.dependencies.length && r.effective_level === 'bounded_proved'));
  assert.ok(mid.some((r) => r.own_level === null));
  assert.ok(run.of('outside', 'normal_postcondition').every((r) => r.own_level === null));
});

test('unsupported arithmetic and solver exhaustion cannot certify a legal Never', async () => {
  const run = await check(`def floating(x: float) -> float:
    """
    @contract
    ensure result >= x
    """
    return x + 1

def no_exit(x: int) -> int:
    """
    @contract
    verify: bounded_proved
    ensure result >= 0
    """
    raise ValueError()
`);
  assert.ok(run.of('floating', 'normal_postcondition').some((r) => !r.completion && r.coverage_gaps.length));
  assert.equal(run.of('no_exit', 'never').length, 0);
  assert.ok(run.of('no_exit', 'normal_postcondition').some((r) => !r.completion && r.coverage_gaps.length));
});

test('possible input aliases create a gap and unsafe declarations preserve independent lint', async () => {
  const run = await check(`from dataclasses import dataclass
@dataclass
class Box:
    n: int

def touch(a: Box, b: Box) -> int:
    """
    @contract
    ensure b.n == old(b.n)
    """
    a.n = 0
    return b.n

def native(x: int) -> int:
    """
    @contract
    verify: unsafe_proved
    ensure result >= 0
    modifies none
    raises none
    reason: platform manifest
    """
    return 10 // x
`);
  assert.ok(
    run
      .of('touch', 'normal_postcondition')
      .some((r) => !r.completion && r.coverage_gaps.some((g) => g.includes('alias'))),
  );
  assert.ok(run.of('native', 'division_domain').some((r) => r.counterexample?.inputs.x === 0));
  assert.ok(run.of('native', 'normal_postcondition').some((r) => r.trusted_scopes.length === 1));
});

test('catching a guarded callee uses its implicit reject condition', async () => {
  const run = await check(`def guarded(x: int) -> int:
    assert x >= 0
    return x

def caller(x: int) -> int:
    """
    @contract
    ensure result >= 0
    """
    try:
        return guarded(x)
    except AssertionError:
        return -x
`);
  const returns = run.of('caller', 'normal_postcondition');
  assert.equal(returns.length, 2);
  assert.ok(returns.every((r) => valid(r) && r.dependencies.length));
  assert.ok(run.of('guarded', 'implicit_postcondition').some((r) => r.observation_events.includes('reject')));
});

test('a caller can trace a coverage gap through two calls to the actual unsupported operation', async () => {
  const run = await check(`def leaf(x: int) -> int:
    if x < 0:
        return external(x)
    return x

def middle(x: int) -> int:
    return leaf(x)

def top(x: int) -> int:
    return middle(x)
`);
  const blocked = run.of('top', 'coverage').find((e) => e.coverage_trace?.length === 2);
  assert.ok(blocked);
  assert.deepEqual(
    blocked.coverage_trace.map((frame) => [frame.symbol, frame.loc.line]),
    [
      ['case.py::middle', 7],
      ['case.py::leaf', 3],
    ],
  );
  assert.match(blocked.coverage_trace.at(-1).reason, /OpaqueCall external/);
});
