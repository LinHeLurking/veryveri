import { makeEvidence } from '../../evidence/index.js';
import type { Evidence, RunContext } from '../../ir.js';
import { explore } from './explore.js';
import type { SchedulerIR } from './ir.js';
import { checkSchedules } from './tlc.js';

/** v.serialUse(op, 'request') observes entry to the bound this.request and the end
 * of that request's lifetime at pending-slot cleanup. Two live invocations on the
 * same constructed session violate it, even if one overwrote the other's slot. */
export async function analyzeScheduler(ir: SchedulerIR, ctx: Pick<RunContext, 'config' | 'artifact'>): Promise<Evidence[]> {
  const { origin, operation, sourceMap, fragment } = ir;
  const assumptions = [
    'One fresh Z3Session. Two successful run submissions, A then B, with primitive query strings and finite nonnegative timeouts.',
    'Standard unmodified Promise, Node child-process streams and timers. No external field writes, prototype changes, or reentrant host callbacks.',
    'delimitedReply environment: spawn and write succeed; current child produces in-limit stdout ending in the matching marker. Distinct markers; any response can be delayed.',
    'Idle expiry, timeout, child failures, synchronous exceptions, unrelated stdout, stderr, and process shutdown are outside the reply environment.',
    'Promise reactions are FIFO, executors and callbacks run to completion; internal assimilation jobs with no session effects are projected onto settlement. Caller may submit between jobs.',
  ];
  const graph = fragment && !ir.diagnostic ? explore(fragment, ir.environment, ctx.config) : null;
  const gap = ir.diagnostic?.message || graph?.gap || undefined;
  const bounds = { session_instances: 1, submitted_calls: 2, max_states: ctx.config.maxStates,
    max_depth: ctx.config.maxDepth, timeout_ms: ctx.config.timeoutMs, environment: 'delimitedReply' };
  const checks = graph?.stats.complete && !gap ? await checkSchedules(graph, ctx) : null;
  const backend = { name: 'finite explicit breadth-first enumeration', version: '1', typescript: ir.typescriptVersion };
  const artifact = ctx.artifact('session-schedules.json', JSON.stringify({ schema_version: 2, backend, bounds, assumptions,
    source_map: sourceMap, fragment: fragment ?? null, graph: graph ?? null, tlc: checks, diagnostic: gap ?? null }, null, 2));
  function result(kind: 'Reachability' | 'Invariant'): Evidence {
    const reach = kind === 'Reachability';
    const check = reach ? checks?.reachability : checks?.invariant;
    const schedule = graph;
    const counterexample = check?.status === 'counterexample' && schedule && check.steps ? check.steps.map(step => {
      const { events, to } = schedule.edges[step - 1];
      return { events, after: schedule.nodes[to] };
    }) : null;
    let missing = gap ?? check?.gap;
    if (!missing && !reach && graph?.serial_use_counterexample && !counterexample)
      missing = 'TLC did not confirm the scheduler counterexample';
    if (!missing && !graph?.overlap_witness) missing = 'no feasible submission of B while A has an active request';
    if (!missing && !reach && !counterexample && !graph?.stats.both_completed) missing = 'no reachable schedule completes both submitted calls';
    const pass = !counterexample && !missing && check?.status === (reach ? 'witness' : 'holds');
    return makeEvidence({ judgment: kind, symbol: `${ir.entry}::Z3Session.run.${reach ? 'overlappingSubmissions' : 'serialUse'}`,
      predicate: reach ? 'B can be submitted while the request of A is active' : 'At most one submitted call has started this.request without cleanup',
      source_origin: reach ? operation : origin, source_map: sourceMap,
      observation_events: reach ? ['this.request.start', 'submit run'] : ['this.request.start', 'this.request.end (clear pending)'],
      target_level: 'bounded_proved', own_level: pass ? 'bounded_proved' : null,
      scope: reach ? 'Existence of one overlapping submission in the two-call delimitedReply model' :
        'All reachable schedules in the two-call, single-session delimitedReply model', applicability: 'A and B call run on the same session',
      assumptions, bounds, coverage_gaps: missing ? [missing] : [],
      coverage_trace: missing ? [{ symbol: 'Z3Session.run', loc: ir.diagnostic?.loc ?? operation, reason: missing }] : [],
      completion: pass || !!counterexample,
      policy_result: counterexample ? 'violated' : pass ? 'satisfied' : 'unknown', counterexample,
      backend_artifact: artifact, explored_states_or_depth: graph ? { ...graph.stats, tlc_distinct: check?.distinct ?? null } : null,
      tool_versions: { 'explicit-scheduler': backend.version, typescript: ir.typescriptVersion, ...(check?.version && { TLC: check.version }) },
      stop_reason: counterexample ? 'Both calls started this.request before A cleared pending' : missing ??
        (reach ? 'TLC witnessed B being submitted while A is active' : 'TLC verified serial use on every reachable transition') });
  }
  return [result('Reachability'), result('Invariant')];
}
