import type { RunContext } from '../../ir.js';
import { runTlc, type TlcResult } from '../../machine/tlc.js';
import type { explore } from './explore.js';

type Schedule = ReturnType<typeof explore>;
type Claim = 'NoOverlappingSubmission' | 'SerialUse';
interface Check {
  claim: Claim;
  specification: string;
  configuration: string;
  output: string;
  exit_code: TlcResult['code'];
  version?: string;
  distinct: number | null;
  status: 'witness' | 'counterexample' | 'holds' | 'unreachable' | 'unknown';
  steps?: number[];
  gap?: string;
}

// A TLC state identifies the last transition, so merging scheduler states does
// not erase the source of a submission. Zero denotes the initial observation.
function specification(graph: Schedule) {
  const tuple = (items: (string | number)[]) => `<<${items.join(', ')}>>`;
  const outgoing = graph.nodes.map((): number[] => []);
  graph.edges.forEach((edge, index) => outgoing[edge.from].push(index + 1));
  const phases = (id: 'A' | 'B') => tuple(graph.nodes.map(node => JSON.stringify(node.calls[id].phase)));
  return [
    '---- MODULE Machine ----', 'VARIABLE step', 'Init == step = 0',
    `From == ${tuple(graph.edges.map(edge => edge.from + 1))}`,
    `To == ${tuple(graph.edges.map(edge => edge.to + 1))}`,
    `Outgoing == ${tuple(outgoing.map(steps => `{${steps.join(', ')}}`))}`,
    `Current == IF step = 0 THEN ${graph.initial_state + 1} ELSE To[step]`,
    "Next == step' \\in Outgoing[Current]", 'Spec == Init /\\ [][Next]_step',
    `PhaseA == ${phases('A')}`, `PhaseB == ${phases('B')}`,
    'SerialUse == ~(PhaseA[Current] = "active" /\\ PhaseB[Current] = "active")',
    'NoOverlappingSubmission == IF step = 0 THEN TRUE ELSE',
    '    ~(PhaseA[From[step]] = "active" /\\ PhaseB[From[step]] = "new" /\\ PhaseB[Current] # "new")',
    '====', '',
  ].join('\n');
}

function witness(graph: Schedule, claim: Claim, log: string) {
  const steps = [...log.matchAll(/^step = (\d+)\s*$/gm)].map(match => Number(match[1]));
  if (steps.shift() !== 0 || !steps.length) return null;
  let current = graph.initial_state;
  // Match each step to an actual edge from the previous node. The final step
  // must exhibit the requested event or the simultaneous active requests.
  for (const step of steps) {
    const edge = graph.edges[step - 1];
    if (!edge || edge.from !== current) return null;
    current = edge.to;
  }
  const last = graph.edges[steps.at(-1)! - 1];
  const before = graph.nodes[last.from].calls, after = graph.nodes[last.to].calls;
  const matches = claim === 'SerialUse' ? after.A.phase === 'active' && after.B.phase === 'active' :
    before.A.phase === 'active' && before.B.phase === 'new' && after.B.phase !== 'new';
  return matches ? steps : null;
}

export async function checkSchedules(graph: Schedule, ctx: Pick<RunContext, 'config' | 'artifact'>) {
  const tla = specification(graph);
  const model = ctx.artifact('Machine.tla', tla);
  async function check(claim: Claim): Promise<Check> {
    const cfg = `SPECIFICATION Spec\nINVARIANT ${claim}\nCHECK_DEADLOCK FALSE\n`;
    const configuration = ctx.artifact('Machine.cfg', cfg);
    let result: TlcResult;
    try {
      result = await runTlc(tla, cfg, ctx.config.timeoutMs);
    } catch (error) {
      result = { code: null, log: String(error), stopped: 'TLC execution failure' };
    }
    const { log, code, stopped } = result;
    const output = ctx.artifact('tlc.log', log);
    const version = log.match(/^TLC2? Version ([^\r\n]+)/m)?.[1];
    const count = [...log.matchAll(/([\d,]+) distinct states? found/g)].at(-1)?.[1];
    const distinct = count ? Number(count.replaceAll(',', '')) : null;
    const artifacts = { claim, specification: model, configuration, output, exit_code: code, version, distinct };
    if (version && !stopped && code === 12 && log.includes(`Invariant ${claim} is violated`)) {
      const steps = witness(graph, claim, log);
      if (steps) return { ...artifacts, status: claim === 'SerialUse' ? 'counterexample' : 'witness', steps };
    }
    if (version && !stopped && code === 0 && log.includes('Model checking completed. No error has been found.') &&
        distinct === graph.edges.length + 1) {
      if (claim === 'SerialUse') return { ...artifacts, status: 'holds' };
      return { ...artifacts, status: 'unreachable', gap: 'TLC exhausted the graph without an overlapping submission' };
    }
    const diagnostic = log.match(/^(?:Error:|Caused by:)\s*[^\n]+/m)?.[0];
    return { ...artifacts, status: 'unknown', gap: stopped ?? diagnostic ?? `Incomplete TLC evidence for ${claim} (exit ${code})` };
  }
  return { reachability: await check('NoOverlappingSubmission'), invariant: await check('SerialUse') };
}
