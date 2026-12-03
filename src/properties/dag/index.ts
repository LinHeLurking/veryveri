import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import { makeEvidence } from '../../evidence/index.js';
import type { Evidence, Expr, Fn, Loc, RunContext } from '../../ir.js';
import { digest } from '../../report.js';
import type { PropertyProgram } from '../ir.js';
import { checkLeanSource, leanInput } from '../lean/runner.js';

const theorem = 'EvidenceDag.rank_is_reachable_min';
const modelScope = 'Topologically numbered finite DAGs, finite adjacency lists, total own grades in Nat, strict descent on each dependency. Every node is reachable from itself.';
// The translation is deliberately partial. Pin the reviewed enclosing implementation and
// its imported policy so edits outside the translated expression cannot silently reuse it.
// The comparison itself is read from the current AST and checked separately by Lean.
const reviewedFinalizer = 'ff39a71428dd34bca8ea622a72af45f703509d8e112af9444eb1fef7c80e02b6';
const reviewedPolicy = '80c5b156238f3c31951f1c101b3683cfd308bcb9e761972f6d08a6314c0d5986';
const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
const parser = (path: string, text: string) => ts.createSourceFile(path, text, ts.ScriptTarget.ES2022, true);
const fingerprint = (file: ts.SourceFile) => digest(printer.printFile(file));

function origin(file: ts.SourceFile, node: ts.Node): Loc {
  const a = file.getLineAndCharacterOfPosition(node.getStart(file));
  const b = file.getLineAndCharacterOfPosition(node.end);
  return { file: file.fileName, line: a.line + 1, column: a.character + 1, endLine: b.line + 1, endColumn: b.character + 1 };
}

function bindStep(program: PropertyProgram, fn: Fn) {
  const file = Object.entries(program.sources).find(([path]) => resolve(path) === resolve(fn.loc.file));
  if (!file) return;
  const source = parser(fn.loc.file, file[1]);
  // Find the resolved declaration, then match the comparison and its assignment in
  // the same branch. A module with similarly named exports is never a certificate.
  const decl = source.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === fn.name);
  if (!decl) return;
  const comparisons: ts.BinaryExpression[] = [];
  function visit(node: ts.Node) {
    if (ts.isIfStatement(node) && ts.isBinaryExpression(node.expression) &&
        node.expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        node.expression.left.getText(source) === 'effective' && ts.isBinaryExpression(node.expression.right) &&
        node.expression.right.left.getText(source) === 'rank[child.effective_level]' &&
        node.expression.right.right.getText(source) === 'rank[effective]' &&
        ts.isExpressionStatement(node.thenStatement) && ts.isBinaryExpression(node.thenStatement.expression)) {
      const assignment = node.thenStatement.expression;
      if (assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken && assignment.left.getText(source) === 'effective' &&
          assignment.right.getText(source) === 'child.effective_level') comparisons.push(node.expression.right);
    }
    ts.forEachChild(node, visit);
  }
  visit(decl);
  if (comparisons.length !== 1) return;
  const comparison = comparisons[0];
  const token = comparison.operatorToken;
  const op = new Map([['<', '<'], ['<=', '≤'], ['>', '>'], ['>=', '≥']]).get(token.getText(source));
  if (!op) return;
  const normalized = file[1].slice(0, token.getStart(source)) + '<' + file[1].slice(token.end);
  const policyPath = resolve(dirname(file[0]), 'policy.ts');
  const policy = Object.entries(program.sources).find(([path]) => resolve(path) === policyPath);
  const reviewed = fingerprint(parser(file[0], normalized)) === reviewedFinalizer &&
    policy !== undefined && fingerprint(parser(policy[0], policy[1])) === reviewedPolicy;
  const inputs = { [file[0]]: digest(file[1]) };
  if (policy) inputs[policy[0]] = digest(policy[1]);
  return { reviewed, op, loc: { ...origin(source, comparison), version: inputs[file[0]] }, inputs };
}

const obligations = [
  ['grade', 'Effective level equals the weakest reachable own level.', [
    'Construct a topological numbering for the host claim IDs from unique rows, resolved edges and acyclicity.',
    'Establish the DFS invariant: active is the current ancestor stack; every finished entry equals the fully expanded child result, including shared children in diamonds.',
    'Show raw.get, Set dependency iteration, visit recursion and cache hits realize the modeled child fold; exclude stack exhaustion and effects from getters, proxies or mutated built-ins.',
    'Extend or narrow the claim for missing/cyclic dependencies, unavailable levels, incomplete evidence and uncovered bounded scopes that null out effective_level.',
  ]],
  ['policy', 'Policy results agree with the target, budget and reachable trust.', [
    'Lift the grade theorem through target ranks, per-row budget overrides, downgrade boundaries and the order of the violated, insufficient, unresolved and forbidden-trust branches.',
    'Cover deny/approved trust, stale audits, prior counterexamples, and invalid budget exceptions.',
  ]],
  ['paths', 'Risk paths contain exactly the paths from each claim to its reachable trusted scopes.', [
    'Induct on paths: prove local scope singleton paths, prefixing every child path, and exact union preserving multiple routes through diamonds.',
    'Prove scope identity, multiplicity, audit updates, digest deduplication and sorting; specify truncated paths for cycles separately.',
  ]],
  ['order', 'Returned claim IDs preserve input order for every traversal order.', [
    'Relate row lookup and rows.map(visit) to the original dense array; show memoization and child traversal do not mutate or reorder inputs.',
    'Handle duplicate identities, sparse arrays, exceptions, re-entrancy and host stack limits, or exclude them from a total-return claim.',
  ]],
] as const;

/** Instantiate the DAG rule only for source-resolved calls in the collected native tests. */
export async function checkDagInduction(program: PropertyProgram, ctx: RunContext): Promise<Evidence[]> {
  if (program.language !== 'typescript') return [];
  const callees = new Set<string>();
  function visit(expr: Expr) {
    if (expr.op === 'call' && typeof expr.value === 'string') callees.add(expr.value);
    expr.args.forEach(visit);
  }
  for (const p of program.properties) for (const step of p.steps) if ('expr' in step) visit(step.expr);
  const rows: Evidence[] = [];
  for (const fn of program.functions.filter(f => f.name === 'finalizeEvidence' && callees.has(f.symbol))) {
    const binding = bindStep(program, fn);
    if (!binding) continue;
    const bindingGap = 'The current source and imported policy do not match the reviewed finalizer translation.';
    let model: Evidence | undefined;
    if (binding.reviewed) {
      const library = readFileSync(new URL('../../../src/properties/dag/EvidenceDag.lean', import.meta.url), 'utf8');
      const site = 'def weaker (parent child : Nat) := if child < parent then child else parent';
      if (library.split(site).length !== 2) throw Error('DAG rule requires a unique rank update expression');
      const source = library.replace(site, `def weaker (parent child : Nat) := if child ${binding.op} parent then child else parent`);
      const checked = await checkLeanSource(source, theorem, ctx.config.timeoutMs);
      const input = ctx.artifact('EvidenceDag.lean', leanInput(source, theorem));
      const output = ctx.artifact('dag-kernel-result.json', JSON.stringify({ theorem, sourceBinding: binding, scope: modelScope, ...checked }, null, 2));
      model = makeEvidence({ symbol: theorem, source_origin: binding.loc, judgment: 'dag_rank_induction',
        predicate: 'The modeled rank fold attains the minimum own grade over exactly the reachable nodes.',
        observation_events: ['model return'], scope: modelScope, applicability: 'Lean DAG model with the bound rank comparison',
        own_level: checked.ok ? 'proved' : null, coverage_gaps: checked.ok ? [] : [checked.reason], stop_reason: checked.reason,
        backend_artifact: input, backend_result_artifact: output, tool_versions: { lean: checked.version, typescript: ts.version } });
      rows.push(model);
    }
    for (const [kind, predicate, gaps] of obligations) {
      rows.push(makeEvidence({ symbol: fn.symbol, source_origin: fn.loc, judgment: `dag_refinement_${kind}`,
        predicate, scope: 'TypeScript finalizer on arbitrary input graphs and host values',
        applicability: 'refinement of the production traversal', own_level: null, observation_events: ['return'],
        dependencies: kind === 'grade' && model ? [model.claim_id] : [],
        coverage_gaps: binding.reviewed ? [...gaps] : [bindingGap, ...gaps], stop_reason: 'Unproved implementation obligations',
      }));
    }
  }
  return rows;
}
