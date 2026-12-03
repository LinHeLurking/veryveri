import { isDeepStrictEqual } from 'node:util';
import type { Config, Evidence, Level, TrustedScope } from '../../../src/ir.js';
import { makeEvidence } from '../../../src/evidence/index.js';

const nodes = ['root', 'mid', 'leaf'] as const;
type Node = typeof nodes[number];
type Edge = readonly [Node, Node];
const edges: Edge[] = [['root', 'mid'], ['root', 'leaf'], ['mid', 'leaf']];
const levels: Level[] = ['runtime_checked', 'bounded_proved', 'proved'];
export const domain = {
  nodes, optional_edges: edges, own_levels: levels, budgets: [0, 1, 2],
  orders: [nodes, [...nodes].reverse()], trusted_leaf: [false, true], target_level: 'proved',
  scope: 'Completed evidence, covered dependencies, trust allowed, one optional unaudited leaf scope.',
};
export interface GraphCase {
  edges: Edge[];
  levels: Record<Node, Level>;
  trustedLeaf: boolean;
  budget: number;
  order: readonly Node[];
}

export function* graphCases(): Generator<[GraphCase]> {
  for (let mask = 0; mask < 2 ** edges.length; mask++)
    for (const root of levels)
      for (const mid of levels)
        for (const leaf of levels)
          for (const trustedLeaf of domain.trusted_leaf)
            for (const budget of domain.budgets)
              for (const order of domain.orders)
                yield [{ edges: edges.filter((_, i) => mask & (1 << i)), levels: { root, mid, leaf }, trustedLeaf, budget, order }];
}

const loc = { file: 'fixture', line: 1, column: 1, endLine: 1, endColumn: 1 };
const native: TrustedScope = {
  symbol: 'native', loc, contract: 'returns a nonnegative value', reason: 'fixture', digest: 'fixture', audit_status: 'unaudited',
};
export function evidenceRows(input: GraphCase): Evidence[] {
  return input.order.map(id => {
    const deps = input.edges.filter(([from]) => from === id).map(([, to]) => to);
    return makeEvidence({
      claim_id: id, symbol: id, source_origin: loc, judgment: 'ensure', predicate: 'fixture',
      own_level: input.levels[id], dependencies: deps, trusted_scopes: id === 'leaf' && input.trustedLeaf ? [native] : [],
      dependency_scopes: Object.fromEntries(deps.map(d => [d, { covered: true, required: 'fixture', provided: 'fixture' }])),
    });
  });
}
export function config(input: GraphCase): Config {
  return { trust: 'allow', maxDowngrade: input.budget, audits: {}, asserts: false, bounds: [0, 0],
    timeoutMs: 10000, fairness: false, maxStates: 100, maxDepth: 10 };
}

// Enumerating all possible paths avoids using the production DFS, grade comparison or trust gate as an oracle.
const possiblePaths: Node[][] = [['root'], ['mid'], ['leaf'], ['root', 'mid'], ['root', 'leaf'], ['mid', 'leaf'], ['root', 'mid', 'leaf']];
function pathsFrom(input: GraphCase, id: Node) {
  return possiblePaths.filter(path => path[0] === id && path.every((to, i) =>
    i === 0 || input.edges.some(([a, b]) => a === path[i - 1] && b === to)));
}
function reachableGrade(input: GraphCase, id: Node) {
  return Math.min(...pathsFrom(input, id).map(path => levels.indexOf(input.levels[path[path.length - 1]])));
}
export function gradesMatch(rows: Evidence[], input: GraphCase) {
  return nodes.every(id => rows.find(row => row.claim_id === id)?.effective_level === levels[reachableGrade(input, id)]);
}
export function policiesMatch(rows: Evidence[], input: GraphCase) {
  return nodes.every(id => {
    const grade = reachableGrade(input, id);
    const policy = grade === 2 ? 'satisfied' : 2 - grade <= input.budget ? 'accepted_with_downgrade' : 'unmet';
    return rows.find(row => row.claim_id === id)?.policy_result === policy;
  });
}
export function inputOrderMatches(rows: Evidence[], input: GraphCase) {
  return isDeepStrictEqual(rows.map(row => row.claim_id), input.order);
}
export function expectedRiskPaths(input: GraphCase, id: Node) {
  return input.trustedLeaf ? pathsFrom(input, id).filter(path => path.at(-1) === 'leaf').map(path => path.join('/')).sort() : [];
}
export function pathsMatch(rows: Evidence[], input: GraphCase) {
  return nodes.every(id => {
    const row = rows.find(row => row.claim_id === id);
    if (!row?.risk_paths || !row.risk_paths.every(path => isDeepStrictEqual(path.trusted_scope, native))) return false;
    return isDeepStrictEqual(row.risk_paths.map(path => path.claims.join('/')).sort(), expectedRiskPaths(input, id));
  });
}
