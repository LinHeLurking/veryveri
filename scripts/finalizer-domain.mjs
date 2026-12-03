// Executed only by repository self-checks. This file is archived with each result.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

const nodes = ['root', 'mid', 'leaf'];
const levels = ['runtime_checked', 'bounded_proved', 'proved'];
const edges = [
  ['root', 'mid'],
  ['root', 'leaf'],
  ['mid', 'leaf'],
];
export const domain = {
  nodes,
  optional_edges: edges,
  own_levels: levels,
  target_level: 'proved',
  budgets: [0, 1, 2],
  orders: [nodes, [...nodes].reverse()],
  trusted_leaf: [false, true],
  scope:
    'All dependency scopes covered, trust allowed, completed input evidence, other fields fixed by the fixture.',
};

// The complete list of paths in this graph gives an oracle independent of the
// finalizer's recursion, memoization, trust propagation and downgrade helper.
const possiblePaths = [['root'], ['mid'], ['leaf'], ...edges, ['root', 'mid', 'leaf']];
const loc = { file: 'fixture', line: 1, endLine: 1, column: 1, endColumn: 1 };
const native = {
  symbol: 'native',
  loc,
  contract: 'returns a nonnegative value',
  reason: 'fixture',
  digest: 'fixture',
  audit_status: 'unaudited',
};

function* cases() {
  for (let mask = 0; mask < 2 ** edges.length; mask++)
    for (const root of levels)
      for (const mid of levels)
        for (const leaf of levels)
          for (const trustedLeaf of domain.trusted_leaf)
            for (const budget of domain.budgets)
              for (const order of domain.orders)
                yield {
                  edges: edges.filter((_, i) => mask & (1 << i)),
                  levels: { root, mid, leaf },
                  trustedLeaf,
                  budget,
                  order,
                };
}

export function checkFinalizer(finalizeEvidence, makeEvidence, samples) {
  let count = 0;
  for (const input of samples ?? cases()) {
    const { edges: selected, levels: own, trustedLeaf, budget, order } = input;
    const paths = possiblePaths.filter((path) =>
      path.every((to, i) => i === 0 || selected.some(([a, b]) => a === path[i - 1] && b === to)),
    );
    const rows = order.map((id) => {
      const deps = selected.filter(([from]) => from === id).map(([, to]) => to);
      return makeEvidence({
        claim_id: id,
        symbol: id,
        source_origin: loc,
        judgment: 'ensure',
        predicate: 'fixture',
        own_level: own[id],
        dependencies: deps,
        trusted_scopes: id === 'leaf' && trustedLeaf ? [native] : [],
        dependency_scopes: Object.fromEntries(
          deps.map((d) => [d, { covered: true, required: 'fixture', provided: 'fixture' }]),
        ),
      });
    });
    count++;
    let actual;
    try {
      actual = finalizeEvidence(rows, { trust: 'allow', maxDowngrade: budget, audits: {} });
    } catch (error) {
      return { cases: count, counterexample: { input, expected: 'normal return', error: String(error) } };
    }
    const returnedIds = actual.map(row => row.claim_id);
    if (!isDeepStrictEqual(returnedIds, order))
      return { cases: count, counterexample: { input, expected: order, actual: returnedIds } };
    for (const row of actual) {
      const reachable = paths.filter((p) => p[0] === row.claim_id);
      const rank = Math.min(...reachable.map((p) => levels.indexOf(own[p.at(-1)])));
      const expected = {
        level: levels[rank],
        policy: rank === 2 ? 'satisfied' : 2 - rank <= budget ? 'accepted_with_downgrade' : 'unmet',
        paths: trustedLeaf
          ? reachable
              .filter((p) => p.at(-1) === 'leaf')
              .map((p) => p.join('/'))
              .sort()
          : [],
      };
      const observed = {
        level: row.effective_level,
        policy: row.policy_result,
        paths: row.risk_paths.map((p) => p.claims.join('/')).sort(),
      };
      if (!isDeepStrictEqual(expected, observed)) {
        const missingPath = expected.paths.find((p) => !observed.paths.includes(p));
        return {
          cases: count,
          counterexample: {
            input,
            claim: row.claim_id,
            expected,
            actual: observed,
            chain: missingPath?.split('/'),
          },
        };
      }
    }
  }
  const expectedCases =
    2 ** edges.length *
    levels.length ** nodes.length *
    domain.trusted_leaf.length *
    domain.budgets.length *
    domain.orders.length;
  if (!samples) assert.equal(count, expectedCases, 'every configuration in the declared domain must be visited');
  return { cases: count, counterexample: null };
}
