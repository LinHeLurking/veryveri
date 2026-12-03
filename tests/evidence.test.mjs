import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEvidence, finalizeEvidence, trustedScope } from '../dist/evidence/index.js';
import { withinBudget, carriesTrust } from '../dist/evidence/policy.js';

const loc = { file: 'lib.ts', line: 1, column: 1, endLine: 1, endColumn: 23 };
const config = { maxDowngrade: 1, trust: 'allow', audits: {}, bounds: [0, 100] };
const row = (id, options = {}) =>
  makeEvidence({
    claim_id: id,
    symbol: id,
    predicate: 'result >= 0',
    judgment: 'ensure',
    source_origin: loc,
    observation_events: ['return'],
    own_level: 'proved',
    ...options,
  });
const unsafe = {
  symbol: 'lib.ts::native',
  loc,
  contract: 'ensure result >= 0\nmodifies none\nraises none',
  reason: 'native ABI',
  digest: 'abc',
  audit_status: 'unaudited',
};

test('each downgrade boundary and trust input matches an independent truth table', () => {
  const minimum = [
    [0, 0, 0],
    [1, 0, 0],
    [2, 1, 0],
  ]; // [target][actual] -> smallest passing budget
  for (const [target, budgets] of minimum.entries())
    for (const [actual, threshold] of budgets.entries()) {
      for (const budget of [0, 1, 2])
        assert.equal(withinBudget(BigInt(actual), BigInt(target), BigInt(budget)), budget >= threshold);
    }
  for (const [direct, inherited, expected] of [
    [false, false, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
  ]) {
    assert.equal(carriesTrust(direct, inherited), expected);
  }
});

test('a strict intermediate gate cannot alter the certificate used by a parent', () => {
  const data = [
    row('a', { dependencies: ['b'] }),
    row('b', { max_downgrade: 0, dependencies: ['c'] }),
    row('c', { own_level: 'runtime_checked', target_level: 'runtime_checked' }),
    row('d', { max_downgrade: 2, dependencies: ['b'] }),
  ];
  const result = finalizeEvidence(data, config);
  assert.deepEqual(
    result.map((e) => [e.effective_level, e.policy_result]),
    [
      ['runtime_checked', 'unmet'],
      ['runtime_checked', 'unmet'],
      ['runtime_checked', 'satisfied'],
      ['runtime_checked', 'accepted_with_downgrade'],
    ],
  );
  assert.deepEqual(data[0].trusted_scopes, []);
});

test('witnesses apply only to the path for which call-site inclusion was established', () => {
  const witness = { required: 'amount = 100', provided: 'amount in 0..100', covered: true };
  const result = finalizeEvidence(
    [
      row('a', { dependencies: ['leaf'], dependency_scopes: { leaf: witness } }),
      row('b', {
        dependencies: ['leaf'],
        dependency_scopes: { leaf: { ...witness, required: 'amount = 101', covered: false } },
      }),
      row('c', { dependencies: ['leaf'] }),
      row('leaf', { own_level: 'bounded_proved', bounds: { amount: [0, 100] } }),
    ],
    config,
  );
  assert.deepEqual(
    result.map((e) => e.effective_level),
    ['bounded_proved', null, null, 'bounded_proved'],
  );
  assert.equal(result[1].policy_result, 'unmet');
  assert.match(result[1].coverage_gaps[0], /101.*0\.\.100/);
});

test('indirect finite scope survives both a general proof and a runtime guard', () => {
  const witness = { required: '0 <= x <= 100', provided: 'x in 0..100', covered: true };
  const rows = [
    row('bounded', { own_level: 'bounded_proved' }),
    row('guard', { own_level: 'runtime_checked' }),
    row('mid', { dependencies: ['bounded', 'guard'], dependency_scopes: { bounded: witness } }),
    row('inside', { dependencies: ['mid'], dependency_scopes: { mid: witness }, max_downgrade: 2 }),
    row('outside', {
      dependencies: ['mid'],
      dependency_scopes: { mid: { ...witness, required: 'x=101', covered: false } },
    }),
    row('unscoped', { dependencies: ['mid'] }),
  ];
  const result = finalizeEvidence(rows, config);
  assert.deepEqual(
    result.slice(2).map((r) => [r.effective_level, r.policy_result]),
    [
      ['runtime_checked', 'unmet'],
      ['runtime_checked', 'accepted_with_downgrade'],
      [null, 'unmet'],
      [null, 'unmet'],
    ],
  );
});

test('risk paths follow used branches, keep diamond links, and survive trust denial', () => {
  const data = [
    row('root', { dependencies: ['left', 'right'] }),
    row('left', { dependencies: ['leaf'] }),
    row('right', { dependencies: ['leaf'] }),
    row('leaf', { own_level: null, policy_result: 'unsafe', completion: true,
      trusted_scopes: [unsafe], assumptions: ['native ABI'] }),
    row('other'),
  ];
  for (const [trust, audits, policy, audit] of [
    ['deny', {}, 'unmet', 'unaudited'],
    ['allow', {}, 'satisfied', 'unaudited'],
    ['approved', { [unsafe.symbol]: 'old' }, 'unmet', 'stale'],
    ['approved', { [unsafe.symbol]: unsafe.digest }, 'satisfied', 'approved'],
  ]) {
    const [root, , , leaf, other] = finalizeEvidence(data, { ...config, trust, audits });
    assert.deepEqual([leaf.own_level, leaf.effective_level, leaf.policy_result],
      [null, null, policy === 'satisfied' ? 'unsafe' : 'unmet']);
    assert.deepEqual(
      root.risk_paths.map((p) => p.claims),
      [
        ['root', 'left', 'leaf'],
        ['root', 'right', 'leaf'],
      ],
    );
    assert.deepEqual(root.assumptions, ['native ABI']);
    assert.equal(root.trusted_scopes.length, 1);
    assert.equal(root.trusted_scopes[0].audit_status, audit);
    assert.equal(root.effective_level, policy === 'satisfied' ? 'proved' : null);
    assert.equal(root.policy_result, policy);
    assert.deepEqual(other.risk_paths, []);
  }
});

test('direct and inherited unsafe sources retain their own location and audit outcome', () => {
  const other = { ...unsafe, symbol: 'native.py::other', loc: { ...loc, file: 'native.py', line: 5 }, digest: 'def' };
  const rows = [row('root', { dependencies: ['middle'], trusted_scopes: [other] }),
    row('middle', { dependencies: ['leaf'] }),
    row('leaf', { own_level: null, completion: true, policy_result: 'unsafe', trusted_scopes: [unsafe] })];
  const [root] = finalizeEvidence(rows, { ...config, trust: 'approved', audits: { [other.symbol]: other.digest } });
  assert.equal(root.policy_result, 'unmet');
  assert.deepEqual(root.risk_paths.map(({ claims, trusted_scope: s }) => [claims, s.loc, s.audit_status]), [
    [['root'], other.loc, 'approved'], [['root', 'middle', 'leaf'], unsafe.loc, 'unaudited'],
  ]);
});

test('conditional proofs require a complete, scoped assumption and a matching bounded call', () => {
  const assumption = { own_level: null, completion: true, policy_result: 'unsafe', trusted_scopes: [unsafe] };
  const match = { required: 'x=0', provided: 'x in 0..10', covered: true };
  const result = finalizeEvidence([
    row('finite', { ...assumption, bounds: { x: [0, 10] } }),
    row('inside', { dependencies: ['finite'], dependency_scopes: { finite: match } }),
    row('outside', { dependencies: ['finite'], dependency_scopes: { finite: { ...match, covered: false } } }),
    row('no-witness', { dependencies: ['finite'] }),
    row('incomplete', { ...assumption, coverage_gaps: ['missing contract'] }),
    row('missing-scope', { ...assumption, trusted_scopes: [] }),
    row('unverified', { own_level: null, dependencies: ['finite'], dependency_scopes: { finite: match } }),
    row('spurious-level', { ...assumption, own_level: 'proved' }),
  ], config);
  assert.equal(result.at(-1).own_level, null);
  assert.deepEqual(result.map(r => [r.effective_level, r.policy_result]), [
    [null, 'unsafe'], ['proved', 'satisfied'], [null, 'unmet'], [null, 'unmet'],
    [null, 'unknown'], [null, 'unknown'], [null, 'unknown'], [null, 'unsafe'],
  ]);
});

test('partial checks, unusable dependencies and cycles cannot pass', () => {
  const result = finalizeEvidence(
    [
      row('cycle-a', { dependencies: ['cycle-b'] }),
      row('cycle-b', { dependencies: ['cycle-a'] }),
      row('missing', { dependencies: ['absent'] }),
      row('stopped', { completion: false, stop_reason: 'timeout' }),
      row('incomplete', { coverage_gaps: ['foreign call'] }),
      row('with-witness', { policy_result: 'violated', counterexample: { x: 0 }, completion: false }),
    ],
    config,
  );
  assert.deepEqual(
    result.map((e) => e.policy_result),
    ['unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'violated'],
  );
  assert.ok(result.every((e) => e.effective_level === null));
});

test('cycles preserve the paths to trust reachable from each entry point', () => {
  const a = row('a', { dependencies: ['b'], trusted_scopes: [unsafe] });
  const b = row('b', { dependencies: ['a'] });
  for (const order of [
    [a, b],
    [b, a],
  ]) {
    const result = finalizeEvidence(order, config);
    assert.ok(result.every((r) => r.policy_result === 'unknown'));
    assert.deepEqual(
      result.find((r) => r.claim_id === 'b').risk_paths.map((p) => p.claims),
      [['b', 'a']],
    );
  }
});

test('audit binds exact source, contract, types, and effective bounded domain', () => {
  const fn = {
    name: 'f',
    symbol: 'lib.ts::f',
    language: 'typescript',
    loc,
    params: [],
    returns: { kind: 'Int' },
    clauses: [{ kind: 'ensure', text: 'result >= 0n', reject: false }],
    modifies: 'none',
    raises: 'none',
    intent: 'bounded_proved',
    trustReason: 'native ABI',
  };
  const text = 'function f(){return a} // unrelated';
  const scope = (f = fn, source = text, cfg = config) =>
    trustedScope(f, { config: cfg, sources: new Map([['lib.ts', source]]) });
  const baseline = scope();
  const audited = { ...config, audits: { [fn.symbol]: baseline.digest } };
  assert.equal(scope(fn, text + '!', audited).audit_status, 'approved');
  assert.equal(scope(fn, text.replace('return a', 'return b'), audited).audit_status, 'stale');
  assert.equal(scope({ ...fn, modifies: 'account' }, text, audited).audit_status, 'stale');
  assert.equal(scope({ ...fn, returns: { kind: 'Bool' } }, text, audited).audit_status, 'stale');
  assert.equal(scope(fn, text, { ...audited, bounds: [0, 101] }).audit_status, 'stale');
});
