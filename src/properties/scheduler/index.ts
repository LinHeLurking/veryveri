import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { makeEvidence } from '../../evidence/index.js';
import type { Evidence, Loc, RunContext } from '../../ir.js';
import { explore } from './explore.js';
import { lowerSession } from './lower.js';
import { isSessionSpec, registration } from './spec.js';
import { checkSyntax, location, MissingSemantics, parse } from './syntax.js';

function snapshot(file: string, ctx: RunContext) {
  const absolute = resolve(file);
  const local = relative(process.cwd(), absolute).split(sep).join('/');
  const key = ctx.sources.has(file) ? file : ctx.sources.has(local) ? local : absolute;
  const text = ctx.sources.get(key) ?? readFileSync(absolute, 'utf8');
  ctx.sources.set(key, text);
  return parse(key, text);
}

/** v.serialUse(op, 'request') observes entry to the bound this.request and the end
 * of that request's lifetime at pending-slot cleanup. Two live invocations on the
 * same constructed session violate it, even if one overwrote the other's slot. */
export function analyzeScheduler(file: string, ctx: RunContext): Evidence[] | null {
  if (!/\.(?:[cm]?ts|tsx)$/.test(file)) return null;
  const spec = snapshot(file, ctx);
  if (!isSessionSpec(spec)) return null;
  const assumptions = [
    'One fresh Z3Session. Two successful run submissions, A then B, with primitive query strings and finite nonnegative timeouts.',
    'Standard unmodified Promise, Node child-process streams and timers. No external field writes, prototype changes, or reentrant host callbacks.',
    'delimitedReply environment: spawn and write succeed; current child produces in-limit stdout ending in the matching marker. Distinct markers; any response can be delayed.',
    'Idle expiry, timeout, child failures, synchronous exceptions, unrelated stdout, stderr, and process shutdown are outside the reply environment.',
    'Promise reactions are FIFO, executors and callbacks run to completion; internal assimilation jobs with no session effects are projected onto settlement. Caller may submit between jobs.',
  ];
  let origin = location(spec), operation = origin;
  let sourceMap: Loc[] = [origin];
  let fragment: ReturnType<typeof lowerSession> | undefined;
  let graph: ReturnType<typeof explore> | undefined;
  let gap: string | undefined;
  try {
    checkSyntax(spec);
    const decl = registration(spec);
    origin = location(decl.goal);
    operation = location(decl.op);
    sourceMap = [origin, operation, location(decl.initial), location(decl.environment)];
    const production = snapshot(decl.path, ctx);
    checkSyntax(production);
    fragment = lowerSession(production);
    sourceMap.push(...Object.values(fragment.sites));
    graph = explore(fragment, location(decl.environment), ctx.config);
    gap = graph.gap || undefined;
  } catch (error) {
    if (!(error instanceof MissingSemantics) && !(error instanceof Error && 'code' in error)) throw error;
    if (error instanceof MissingSemantics) sourceMap.push(location(error.node));
    gap = error.message;
  }
  const bounds = { session_instances: 1, submitted_calls: 2, max_states: ctx.config.maxStates,
    max_depth: ctx.config.maxDepth, timeout_ms: ctx.config.timeoutMs, environment: 'delimitedReply' };
  const backend = { name: 'finite explicit breadth-first enumeration', version: '1', typescript: ts.version };
  const artifact = ctx.artifact('session-schedules.json', JSON.stringify({ schema_version: 1, backend, bounds, assumptions,
    source_map: sourceMap, fragment: fragment ?? null, graph: graph ?? null, diagnostic: gap ?? null }, null, 2));
  function result(kind: 'Reachability' | 'Invariant'): Evidence {
    const reach = kind === 'Reachability';
    const counterexample = !reach && graph?.serial_use_counterexample || null;
    let missing = gap;
    if (!missing && !graph?.overlap_witness) missing = 'no feasible submission of B while A has an active request';
    if (!missing && !reach && !counterexample && !graph?.stats.both_completed) missing = 'no reachable schedule completes both submitted calls';
    const pass = !counterexample && !missing;
    return makeEvidence({ judgment: kind, symbol: `${spec.fileName}::Z3Session.run.${reach ? 'overlappingSubmissions' : 'serialUse'}`,
      predicate: reach ? 'B can be submitted while the request of A is active' : 'At most one submitted call has started this.request without cleanup',
      source_origin: reach ? operation : origin, source_map: sourceMap,
      observation_events: reach ? ['this.request.start', 'submit run'] : ['this.request.start', 'this.request.end (clear pending)'],
      target_level: 'bounded_proved', own_level: pass ? 'bounded_proved' : null,
      scope: 'All reachable schedules in the two-call, single-session delimitedReply fragment', applicability: 'A and B call run on the same session',
      assumptions, bounds, coverage_gaps: missing ? [missing] : [],
      coverage_trace: missing ? [{ symbol: 'Z3Session.run', loc: fragment ? operation : sourceMap[sourceMap.length - 1], reason: missing }] : [],
      completion: pass || !!counterexample,
      policy_result: counterexample ? 'violated' : pass ? 'satisfied' : 'unknown', counterexample,
      backend_artifact: artifact, explored_states_or_depth: graph?.stats ?? null,
      tool_versions: { 'explicit-scheduler': backend.version, typescript: ts.version },
      stop_reason: counterexample ? 'Both calls started this.request before A cleared pending' : missing ??
        (reach ? 'Exhaustive search includes a submission of B while A is active' : 'Exhausted reachable states with mutually exclusive request lifetimes') });
  }
  return [result('Reachability'), result('Invariant')];
}
