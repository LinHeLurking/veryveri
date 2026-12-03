import type { Config, Loc } from '../../ir.js';
import type { Handler, SessionFragment } from './lower.js';

type Id = 'A' | 'B';
const ids: Id[] = ['A', 'B'];
type Phase = 'new' | 'queued' | 'active' | 'cleaned' | 'settled' | 'released';
interface State {
  calls: Record<Id, { phase: Phase; predecessor: Id | null }>;
  tail: Id | null;
  pending: Id | null;
  jobs: { kind: 'continuation' | 'adopt' | 'release'; call: Id }[];
}
interface Event { action: string; call: Id; source: Loc }
interface Step { state: State; events: Event[] }
interface Edge { from: number; to: number; events: Event[] }

function steps(current: State, fragment: SessionFragment, environment: Loc): Step[] {
  const result: Step[] = [];
  function transition(handler: Handler, id: Id) {
    const s = structuredClone(current), events: Event[] = [];
    if (handler === 'reply') events.push({ action: 'environment.delimitedReply', call: id, source: environment });
    if (handler === 'continuation' || handler === 'adopt' || handler === 'release') s.jobs.shift();
    function settle() {
      s.calls[id].phase = 'settled';
      if (fragment.publishTail) s.jobs.push({ kind: 'release', call: id });
    }
    function execute(name: Handler) {
      for (const { op, source } of fragment.instructions[name]) {
        events.push({ action: op, call: id, source });
        switch (op) {
          case 'call request': execute('request'); break;
          case 'register Promise continuation': {
            const pred = fragment.receiver === 'queue' ? s.tail : null;
            s.calls[id] = { phase: 'queued', predecessor: pred };
            if (!pred || s.calls[pred].phase === 'released') s.jobs.push({ kind: 'continuation', call: id });
            break;
          }
          case 'publish queue tail': s.tail = id; break;
          case 'this.request.start': s.calls[id].phase = 'active'; break;
          case 'install pending': s.pending = id; break;
          case 'this.request.end (clear pending)':
            s.pending = null;
            s.calls[id].phase = 'cleaned';
            break;
          case 'resolve request Promise':
            if (fragment.receiver === 'direct') settle();
            else s.jobs.push({ kind: 'adopt', call: id });
            break;
          // Internal assimilation steps that only attach reactions have no source-state effects.
          case 'continuation adopts settled request': settle(); break;
          case 'queue-tail reaction settles':
            s.calls[id].phase = 'released';
            for (const waiter of ids) if (s.calls[waiter].phase === 'queued' && s.calls[waiter].predecessor === id)
              s.jobs.push({ kind: 'continuation', call: waiter });
            break;
        }
      }
    }
    execute(handler);
    result.push({ state: s, events });
  }
  // B may be submitted in A's stack, in a caller microtask, or in a later turn.
  // Each run body and each Promise executor runs synchronously to completion.
  const submit = ids.find(id => current.calls[id].phase === 'new');
  if (submit) transition('run', submit);
  const job = current.jobs[0];
  if (job) transition(job.kind, job.call);
  // A data callback runs after the microtask checkpoint. Delaying it indefinitely
  // contributes stuttering and cannot create an additional safety state.
  if (!job && current.pending) transition('reply', current.pending);
  return result;
}

export function explore(fragment: SessionFragment, environment: Loc, config: Config) {
  const initial: State = { calls: { A: { phase: 'new', predecessor: null }, B: { phase: 'new', predecessor: null } },
    pending: null, tail: null, jobs: [] };
  const nodes = [initial], depth = [0], edges: Edge[] = [], parent: (Edge | undefined)[] = [undefined];
  const known = new Map([[JSON.stringify(initial), 0]]);
  const started = performance.now();
  let overlap: Edge | undefined, violation: Edge | undefined, bothCompleted = false, gap = '';
  if (!config.maxStates) gap = 'state budget excludes the initial state';
  for (let from = 0; from < nodes.length && !gap; from++) {
    if (performance.now() - started >= config.timeoutMs) { gap = 'scheduler enumeration timeout'; break; }
    const state = nodes[from];
    for (const step of steps(state, fragment, environment)) {
      const key = JSON.stringify(step.state);
      let to = known.get(key);
      if (to === undefined) {
        if (nodes.length >= config.maxStates) { gap = 'scheduler state limit reached'; break; }
        if (depth[from] + 1 > config.maxDepth) { gap = 'scheduler depth limit reached'; break; }
        to = nodes.length;
        known.set(key, to);
        nodes.push(step.state);
        depth.push(depth[from] + 1);
        parent[to] = { from, to, events: step.events };
      }
      const edge = { from, to, events: step.events };
      edges.push(edge);
      if (state.calls.A.phase === 'active' && state.calls.B.phase === 'new' && step.state.calls.B.phase !== 'new') overlap ??= edge;
      if (ids.every(id => step.state.calls[id].phase === 'active')) violation ??= edge;
      if (ids.every(id => ['settled','released'].includes(step.state.calls[id].phase))) bothCompleted = true;
    }
  }
  function trace(last?: Edge) {
    if (!last) return null;
    const path: Edge[] = [];
    for (let e: Edge | undefined = last; e; e = parent[e.from]) path.unshift(e);
    return path.map(e => ({ events: e.events, after: nodes[e.to] }));
  }
  return { initial_state: 0, nodes, edges, overlap_witness: trace(overlap), serial_use_counterexample: trace(violation),
    stats: { states: nodes.length, transitions: edges.length, depth: Math.max(...depth), complete: !gap, both_completed: bothCompleted }, gap };
}
