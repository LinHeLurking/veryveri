import { makeEvidence } from '../evidence/index.js';
import type { Evidence, RunContext, SourceIR } from '../ir.js';
import { buildGraph } from './graph.js';
import { parseSpec } from './spec.js';
import type { Goal, ModuleSpec } from './spec.js';
import { generate, outcome, runTlc } from './tlc.js';

export async function analyzeMachines(irs: SourceIR[], ctx: RunContext): Promise<Evidence[]> {
  const models = irs.filter(ir => ir.moduleSpec).map(ir => ({ ir, spec: parseSpec(ir, ctx.sources.get(ir.file) ?? '') }));
  return checkModels(models, irs, ctx);
}

/** Check source-bound models from either declaration frontend through the same finite relation and TLC runner. */
export async function checkModels(models: {ir: SourceIR; spec: ModuleSpec; modelArtifact?: string}[], irs: SourceIR[], ctx: RunContext): Promise<Evidence[]> {
  const rows: Evidence[] = [];
  for (const { ir, spec, modelArtifact } of models) {
    const graph = buildGraph(spec, ir, irs, ctx.config);
    const mapping = {
      module: spec.name,
      source: spec.loc,
      bindings: Object.fromEntries(spec.fields),
      declarations: spec.origins,
      initializers: spec.initOrigins,
      operations: graph.operations.map((op) => ({
        name: op.name,
        symbol: op.fn.symbol,
        source: op.fn.loc,
        atomic: op.atomic,
        task: op.task ?? null,
        instructions: op.instructions.map(({ stmt, next, alternate }) => ({
          kind: stmt.kind,
          source: stmt.loc,
          next,
          alternate
        }))
      })),
      initial_node: 1,
      nodes: graph.nodes,
      edges: graph.edges
    };
    const sourceMap = ctx.artifact('machine-map.json', JSON.stringify(mapping));
    const goals: Goal[] = spec.goals.length
      ? spec.goals
      : [
          {
            name: 'Module',
            kind: 'invariant',
            text: 'module declarations',
            events: [],
            predicates: [],
            loc: spec.loc,
            gap: 'missing module goal'
          }
        ];
    for (const goal of goals) {
      const artifacts: Record<string, unknown> = {
        schema_version: 1,
        module: spec.name,
        property: goal.name,
        predicate: goal.text,
        ...(modelArtifact && { model_ir: modelArtifact }),
        source_map: sourceMap
      };
      const bounds = {
        initial: { ...spec.initial },
        state_domains: Object.fromEntries(
          Object.entries(spec.initial).map(([field, value]) => [
            field,
            typeof value === 'number'
              ? (ctx.config.targets?.[spec.name]?.bounds?.[field] ?? ctx.config.bounds)
              : typeof value === 'boolean'
                ? [false, true]
                : 'reachable string literals'
          ])
        ),
        max_states: ctx.config.maxStates,
        max_depth: ctx.config.maxDepth,
        timeout_ms: ctx.config.timeoutMs,
        active_invocations_per_operation: 1
      };
      const stats: Record<string, unknown> = {
        lowered_states: graph.nodes.length,
        lowered_depth: graph.depth,
        tlc: null
      };
      const assumptions = [
        `Explicit initial state and field mapping for ${spec.name}`,
        ...(spec.recordState ? ['Ordinary mutable state record with direct scalar fields; all state changes occur through the registered source operations'] : []),
        'One in-flight invocation per source operation; independent invocations interleave at lowered statements',
        'Open invocation of ordinary operations; environment otherwise stutters, with no external writes or faults',
        ...graph.operations
          .filter((op) => op.atomic)
          .map((op) => `Declared atomic operation ${op.fn.symbol}`),
        ...graph.operations
          .filter((op) => op.task || spec.weakFair?.has(op.name))
          .map((op) => {
            const fair = ctx.config.fairness && (spec.weakFair?.has(op.name) ?? !!op.task);
            return `${op.task ? 'Task readiness declared' : 'Open invocation'} for ${op.fn.symbol}; ${fair ? 'weak fairness' : 'fairness disabled'}`;
          })
      ];
      const gaps = [graph.gap, goal.gap].filter((s): s is string => !!s);
      let passed = false,
        counterexample: unknown = null;
      const tool_versions: Record<string, string> = {};
      if (!gaps.length) {
        try {
          const { tla, cfg } = generate(spec, graph, goal, ctx.config.fairness);
          artifacts.specification = ctx.artifact('Machine.tla', tla);
          artifacts.configuration = ctx.artifact('Machine.cfg', cfg);
          const checked = await runTlc(tla, cfg, ctx.config.timeoutMs);
          artifacts.output = ctx.artifact('tlc.log', checked.log);
          artifacts.exit_code = checked.code;
          const result = outcome(checked, graph, goal);
          if (result.version) tool_versions.TLC = result.version;
          stats.tlc = result.stats;
          passed = !!result.passed;
          counterexample = result.counterexample ?? null;
          if (result.gap) gaps.push(result.gap);
        } catch (error) {
          gaps.push(String(error));
        }
      }
      const status = counterexample ? 'violated' : passed ? 'satisfied' : 'unknown';
      const stop = counterexample
        ? 'TLC found a counterexample'
        : passed
          ? 'TLC completed finite model checking'
          : gaps.join('; ');
      Object.assign(artifacts, { status, stop_reason: stop, bounds, stats, tool_versions, assumptions });
      const artifact = ctx.artifact('machine-result.json', JSON.stringify(artifacts, null, 2));
      rows.push(
        makeEvidence({
          symbol: `${ir.file}::${spec.name}.${goal.name}`,
          predicate: goal.text,
          judgment: goal.kind === 'invariant' ? 'Invariant' : 'Temporal',
          source_origin: goal.loc,
          target_level: spec.intent,
          observation_events: goal.events.length ? goal.events : ['init', 'step'],
          applicability: goal.selector ?? 'all reachable states',
          scope: `Finite reachable model of ${spec.name}, ${goal.selector ? `${goal.selector}[${goal.events.join(',')}]` : 'all legal schedules including stuttering'}`,
          own_level: passed ? 'bounded_proved' : null,
          policy_result: status,
          completion: passed,
          coverage_gaps: gaps,
          counterexample,
          assumptions,
          bounds,
          source_map: [goal.loc, ...spec.origins, ...graph.operations.map((op) => op.fn.loc)],
          stop_reason: stop,
          backend_artifact: artifact,
          tool_versions,
          explored_states_or_depth: stats
        })
      );
    }
  }
  return rows;
}
