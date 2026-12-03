import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Expr } from '../ir.js';
import type { Graph } from './graph.js';
import type { Goal, ModuleSpec, Scalar } from './spec.js';

/** @contract
 * verify: bounded_proved
 * bounds: terms.length=0..3
 * ensure result === '<<' + terms.join(', ') + '>>'
 */
const tuple = (terms: string[]) => `<<${terms.join(', ')}>>`;
const tlaValue = (value: Scalar) =>
  typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE') : JSON.stringify(value);
/** @contract
 * ensure op !== 'old' || !allowOld || (result.entry && !result.allowOld)
 * ensure op === 'old' || (result.entry === entry && result.allowOld === allowOld)
 * ensure result.valid === (op !== 'old' || allowOld)
 */
function operandScope(op: string, entry: boolean, allowOld: boolean) {
  if (op === 'old') return { entry: true, allowOld: false, valid: allowOld };
  return { entry, allowOld, valid: true };
}

/** @contract
 * ensure !entry || result === 'Entry' + index + '[node]'
 * ensure entry || result === 'Value' + index + '[node]'
 */
function stateReference(index: string, entry: boolean): string {
  return `${entry ? 'Entry' : 'Value'}${index}[node]`;
}

/** @contract
 * ensure op !== '==' || result === '(' + left + ' = ' + right + ')'
 * ensure op !== '!=' || result === '(' + left + ' # ' + right + ')'
 * ensure op !== 'and' || result === '(' + left + ' /\\ ' + right + ')'
 * ensure op !== 'or' || result === '(' + left + ' \\/ ' + right + ')'
 * ensure op !== '-' || result === '(' + left + ' - ' + right + ')'
 * ensure op === '==' || op === '!=' || op === 'and' || op === 'or' || op === '-' || result === '(' + left + ' ' + op + ' ' + right + ')'
 */
function binaryPredicate(op: string, left: string, right: string): string {
  const token = op === '==' ? '=' : op === '!=' ? '#' : op === 'and' ? '/\\' : op === 'or' ? '\\/' : op;
  return `(${left} ${token} ${right})`;
}

/** @contract
 * ensure e.op !== 'bool' || result === (e.value === true ? 'TRUE' : 'FALSE')
 * ensure e.op !== 'var' || result === (entry ? 'Entry' : 'Value') + fields[String(e.value)] + '[node]'
 * ensure e.op !== 'old' || e.args[0]?.op !== 'var' || result === 'Entry' + fields[String(e.args[0].value)] + '[node]'
 */
function predicate(e: Expr, fields: Record<string, string>, entry: boolean, allowOld: boolean): string {
  const scope = operandScope(e.op, entry, allowOld);
  if (!scope.valid) throw new Error('old is defined only on operation boundaries');
  // old changes the evaluation context for its operand. A second old in that
  // context is invalid even when it occurs immediately inside the first one.
  const node = e.op === 'old' ? e.args[0] : e;
  const sub = (i: number) => predicate(node.args[i], fields, scope.entry, scope.allowOld);
  switch (node.op) {
    case 'old':
      throw new Error('old is defined only on operation boundaries');
    case 'var': {
      const index = fields[String(node.value)];
      if (typeof index !== 'string') throw new Error(`unknown state field ${node.value}`);
      return stateReference(index, scope.entry);
    }
    case 'int':
      if (!/^\d+$/.test(String(node.value)) || Number(node.value) > 2147483647)
        throw new Error('unsupported TLC integer literal');
      return String(node.value);
    case 'str':
      return tlaValue(String(node.value));
    case 'bool':
      return node.value === true ? 'TRUE' : 'FALSE';
    case 'not':
      return `(~${sub(0)})`;
    case 'neg':
      return `(-${sub(0)})`;
    case '==':
    case '!=':
    case 'and':
    case 'or':
    case '+':
    case '-':
    case '*':
    case '<':
    case '>':
    case '<=':
    case '>=':
      return binaryPredicate(node.op, sub(0), sub(1));
  }
  throw new Error(`unknown module operator ${node.op}`);
}
/** @contract
 * ensure result === '((node \\in {' + entries + '}) => ' + onEntry + ') /\\ ((node \\in {' + exits + '}) => ' + onExit + ')'
 */
function boundaryClaim(entries: string, onEntry: string, exits: string, onExit: string): string {
  return `((node \\in {${entries}}) => ${onEntry}) /\\ ((node \\in {${exits}}) => ${onExit})`;
}

/** @contract
 * ensure result.cfg === 'SPECIFICATION Spec\n' + (goal.kind === 'invariant' ? 'INVARIANT' : 'PROPERTY') + ' Claim\nCHECK_DEADLOCK FALSE\n'
 */
export function generate(spec: ModuleSpec, graph: Graph, goal: Goal, fairness: boolean) {
  const lines = ['---- MODULE Machine ----', 'EXTENDS Integers', 'VARIABLE node', 'Init == node = 1'];
  const fields: Record<string, string> = Object.create(null);
  for (const [index, alias] of [...spec.fields.keys()].entries()) {
    fields[alias] = String(index);
    lines.push(`\\* ${alias} = ${spec.fields.get(alias)}`);
    lines.push(`Value${index} == ${tuple(graph.nodes.map((n) => tlaValue(n.values[alias])))}`);
    lines.push(`Entry${index} == ${tuple(graph.nodes.map((n) => tlaValue(n.observed.old[alias])))}`);
  }
  const actions = graph.operations.map((op, i) => {
    lines.push(`\\* ${op.fn.symbol.replace(/[\r\n]/g, ' ')}`);
    lines.push(`Edges${i} == ${tuple(graph.edges.map((e) => `{${e[i].join(', ')}}`))}`);
    lines.push(`Action${i} == node' \\in Edges${i}[node]`);
    return `Action${i}`;
  });
  lines.push(`Next == ${actions.join(' \\/ ')}`);
  const fair = graph.operations.flatMap((op, i) =>
    fairness && (spec.weakFair?.has(op.name) ?? !!op.task) ? [`WF_node(Action${i})`] : []);
  lines.push(`Spec == ${['Init', '[][Next]_node', ...fair].join(' /\\ ')}`);
  const p = (i: number, entry = false) => predicate(goal.predicates[i], fields, entry, !!goal.selector);
  let formula: string;
  if (goal.selector) {
    const op = graph.operations.findIndex((o) => o.name === goal.selector);
    if (op < 0) throw new Error(`unbound operation selector ${goal.selector}`);
    const entryIds: number[] = [],
      exitIds: number[] = [];
    for (const [i, n] of graph.nodes.entries()) {
      const obs = n.observed;
      if (obs.op !== op) continue;
      if (goal.events.includes('entry') && (obs.atomic || obs.event === 'entry')) entryIds.push(i + 1);
      if (
        (obs.event === 'return' || obs.event === 'reject') &&
        (goal.events.includes(obs.event) || goal.events.includes('exit'))
      )
        exitIds.push(i + 1);
    }
    formula = boundaryClaim(entryIds.join(', '), p(0, true), exitIds.join(', '), p(0));
  } else if (goal.kind === 'always') formula = `[](${p(0)})`;
  else if (goal.kind === 'eventually') formula = `<>(${p(0)})`;
  else if (goal.kind === 'leads_to') formula = `(${p(0)}) ~> (${p(1)})`;
  else formula = p(0);
  lines.push(`Claim == ${formula}`, '====', '');
  return {
    tla: lines.join('\n'),
    cfg: `SPECIFICATION Spec\n${goal.kind === 'invariant' ? 'INVARIANT' : 'PROPERTY'} Claim\nCHECK_DEADLOCK FALSE\n`
  };
}
export interface TlcResult {
  log: string;
  code: number | string | null;
  stopped?: string;
}
/** @contract
 * ensure !(timeout <= 0) || result.stopped === 'TLC timeout'
 */
export async function runTlc(tla: string, cfg: string, timeout: number): Promise<TlcResult> {
  if (timeout <= 0) return { code: null, log: '', stopped: 'TLC timeout' };
  const jar = resolve(
    process.env.VERYVERI_TLC_JAR ?? fileURLToPath(new URL('../../.tools/tla2tools.jar', import.meta.url))
  );
  const dir = await mkdtemp(join(tmpdir(), 'veryveri-tlc-'));
  try {
    await Promise.all([writeFile(join(dir, 'Machine.tla'), tla), writeFile(join(dir, 'Machine.cfg'), cfg)]);
    return await new Promise<TlcResult>((done) => {
      execFile(
        'java',
        [
          '-Xmx512m',
          '-XX:+UseParallelGC',
          // TLC extracts standard modules into java.io.tmpdir. Concurrent JVMs must not
          // truncate one another's copy while SANY is parsing it.
          `-Djava.io.tmpdir=${dir}`,
          '-cp',
          jar,
          'tlc2.TLC',
          '-workers',
          '1',
          '-config',
          'Machine.cfg',
          'Machine'
        ],
        { cwd: dir, timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
        (error, stdout, stderr) => {
          const log = stdout + stderr;
          done({
            log,
            code: error ? (error.code ?? null) : 0,
            stopped: error?.killed
              ? 'TLC timeout'
              : error && typeof error.code !== 'number'
                ? `TLC execution failure: ${error.message}`
                : undefined
          });
        }
      );
    });
  } finally {
    if (resolve(dir) === join(resolve(tmpdir()), basename(dir)) && basename(dir).startsWith('veryveri-tlc-'))
      await rm(dir, { recursive: true, force: true });
  }
}
export function outcome(result: TlcResult, graph: Graph, goal: Goal) {
  const { log } = result;
  const version = log.match(/^TLC2? Version ([^\r\n]+)/m)?.[1];
  const counts = [...log.matchAll(/([\d,]+) states? generated, ([\d,]+) distinct states? found/g)].at(-1);
  const asNumber = (n: string) => Number(n.replaceAll(',', ''));
  const depth = log.match(/depth of the complete state graph search is ([\d,]+)/);
  const stats = {
    generated: counts ? asNumber(counts[1]) : null,
    distinct: counts ? asNumber(counts[2]) : null,
    depth: depth ? asNumber(depth[1]) : null
  };
  if (
    !result.stopped &&
    result.code === 0 &&
    log.includes('Model checking completed. No error has been found.')
  )
    return { version, stats, passed: true };
  const violation =
    /Invariant Claim is violated|Temporal properties were violated|Property Claim is violated/.test(log);
  if (!result.stopped && violation) {
    const ids = [...log.matchAll(/^(?:\/\\\s*)?node = (\d+)\s*$/gm)].map((m) => Number(m[1]));
    const back = log.match(/Back to state (\d+)/i);
    const stuttering = /^State \d+: Stuttering\s*$/m.test(log);
    const loop_start = back ? Number(back[1]) - 1 : stuttering ? ids.length - 1 : null;
    const hasStep = (from: number, to: number) =>
      from === to || graph.edges[from - 1]?.some((targets) => targets.includes(to));
    if (
      ids[0] === 1 &&
      ids.every((id, i) => graph.nodes[id - 1] && (i === 0 || hasStep(ids[i - 1], id))) &&
      (loop_start === null ||
        (loop_start >= 0 && loop_start < ids.length && hasStep(ids.at(-1)!, ids[loop_start]))) &&
      (goal.kind === 'invariant' || goal.kind === 'always' || loop_start !== null)
    ) {
      const trace = ids.map((id) => {
        const { observed, values, frames } = graph.nodes[id - 1];
        const operation = graph.operations[observed.op];
        return {
          node: id,
          state: { ...values },
          operation: operation?.fn.symbol ?? null,
          event: observed.event,
          source: observed.loc,
          entry_source: operation?.fn.loc ?? null,
          entry_state: { ...observed.old },
          running: frames.flatMap((f, i) =>
            f ? [{ operation: graph.operations[i].fn.symbol, pc: f.pc, locals: f.locals }] : []
          )
        };
      });
      return {
        version,
        stats,
        counterexample: {
          steps: trace.length - 1,
          trace,
          loop_start,
          cycle: loop_start === null ? null : [...trace.slice(loop_start), trace[loop_start]]
        }
      };
    }
  }
  const message = log.match(/^(?:Error:|Caused by:|Exception[^\n]*:)\s*([^\n]*)/m)?.[0];
  return { version, stats, gap: result.stopped ?? message ?? `TLC did not complete (exit ${result.code})` };
}
