import { expandComparison } from '../ir-comparisons.js';
import { selectionBranches } from '../ir-selection.js';
import type { Config, Expr, Fn, Loc, SourceIR, Stmt, Type } from '../ir.js';
import { int } from './spec.js';
import type { ModuleSpec, Scalar, Values } from './spec.js';

interface Instruction {
  stmt: Stmt;
  next: number;
  alternate?: number;
}
export interface Operation {
  name: string;
  fn: Fn;
  atomic: boolean;
  task?: Expr;
  instructions: Instruction[];
  mappings: Map<string, string>;
  first: number;
}
interface Frame {
  pc: number;
  locals: Values;
  entry: Values;
}
export interface Observation {
  op: number;
  event: 'init' | 'entry' | 'step' | 'return' | 'reject';
  loc: Loc;
  old: Values;
  atomic: boolean;
}
export interface Node {
  values: Values;
  frames: (Frame | null)[];
  observed: Observation;
}
export interface Graph {
  nodes: Node[];
  edges: number[][][];
  operations: Operation[];
  depth: number;
  gap?: string;
}

function load(name: string, values: Values): Scalar {
  if (!Object.hasOwn(values, name)) throw new Error(`unbound scalar ${name}`);
  return values[name];
}
function boolean(v: Scalar): boolean {
  if (typeof v !== 'boolean') throw new Error('expected boolean condition');
  return v;
}
// Source expressions and task guards share this evaluator. No contract `require`
// filters an invocation. Reads are limited to mapped scalar fields and locals.
function evaluate(
  e: Expr,
  values: Values,
  locals: Values,
  mappings: Map<string, string>,
  guard = false
): Scalar {
  const arg = (i: number) => evaluate(e.args[i], values, locals, mappings, guard);
  switch (e.op) {
    case 'compareChain':
      return evaluate(expandComparison(e), values, locals, mappings, guard);
    case 'bindValue': {
      const binding = { [String(e.value)]: arg(0) };
      return guard ? evaluate(e.args[1], { ...values, ...binding }, locals, mappings, true)
        : evaluate(e.args[1], values, { ...locals, ...binding }, mappings);
    }
    case 'var':
      return load(String(e.value), guard ? values : locals);
    case 'int':
      return int(Number(e.value));
    case 'pyIs':
      if (e.value === 'bool') return typeof arg(0) === 'boolean';
      throw new Error('unsupported runtime class ' + e.value);
    case 'bool':
      if (typeof e.value !== 'boolean') throw new Error('invalid boolean literal');
      return e.value;
    case 'str':
      return String(e.value);
    case 'field': {
      const base = e.args[0];
      if (base?.op !== 'var') throw new Error('expected a directly mapped field');
      const field = mappings.get(`${base.value}.${e.value}`);
      if (!field) throw new Error(`unmapped field ${base.value}.${e.value}`);
      return load(field, values);
    }
    case 'and':
      return e.args.every((_, i) => boolean(arg(i)));
    case 'or':
      return e.args.some((_, i) => boolean(arg(i)));
    case 'not':
      return !boolean(arg(0));
    case 'ite':
      return boolean(arg(0)) ? arg(1) : arg(2);
    case 'neg': {
      const v = arg(0);
      if (typeof v !== 'number') throw new Error('expected integer');
      return int(-v);
    }
  }
  if (!['==', '!=', '<', '<=', '>', '>=', '+', '-', '*'].includes(e.op))
    throw new Error(`unsupported expression ${e.op} ${e.value ?? ''}`);
  const a = arg(0),
    b = arg(1);
  if (typeof a !== typeof b) throw new Error('mixed scalar types are unsupported');
  if (e.op === '==') return a === b;
  if (e.op === '!=') return a !== b;
  if (typeof a !== 'number' || typeof b !== 'number') throw new Error(`expected integer operands of ${e.op}`);
  switch (e.op) {
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '>':
      return a > b;
    case '>=':
      return a >= b;
    case '+':
      return int(a + b);
    case '-':
      return int(a - b);
    default:
      return int(a * b);
  }
}
function compile(body: Stmt[], code: Instruction[], next: number, breakTarget?: number): number {
  for (const stmt of [...body].reverse()) {
    if (stmt.kind === 'select') {
      const branches = compile(selectionBranches(stmt), code, next, stmt.selection === 'fallthrough' ? next : breakTarget);
      next = code.push({ stmt, next: branches }) - 1;
      continue;
    }
    if (stmt.kind === 'break') {
      if (breakTarget === undefined) throw new Error('break outside a supported control structure');
      next = code.push({ stmt, next: breakTarget }) - 1;
      continue;
    }
    const alternate = stmt.kind === 'if' ? compile(stmt.otherwise ?? [], code, next, breakTarget) : undefined;
    const target = stmt.kind === 'if' ? compile(stmt.body ?? [], code, next, breakTarget) : next;
    next = code.push({ stmt, next: target, alternate }) - 1;
  }
  return next;
}
function compatible(type: Type, value: Scalar): boolean {
  if (type.kind === 'Literal') return type.values.includes(value);
  return (
    (type.kind === 'Int' && typeof value === 'number') ||
    (type.kind === 'Bool' && typeof value === 'boolean') ||
    (type.kind === 'String' && typeof value === 'string')
  );
}
function bind(spec: ModuleSpec, ir: SourceIR, irs: SourceIR[]): Operation[] {
  const ops: Operation[] = [];
  const files = new Set([ir.file]);
  const seenFields = new Set<string>();
  for (const name of spec.operations) {
    const matches = irs.flatMap((source) =>
      source.functions.filter((fn) => fn.symbol === name || (source.file === ir.file && fn.name === name))
    );
    if (matches.length !== 1) throw new Error(`missing or ambiguous source operation ${name}`);
    const fn = matches[0];
    if (ops.some((o) => o.fn.symbol === fn.symbol)) throw new Error(`duplicate operation ${fn.symbol}`);
    files.add(fn.loc.file);
    if (fn.async) throw new Error('Asynchronous operation requires scheduling semantics: '+fn.symbol);
    if (fn.params.length !== 1) throw new Error(`${fn.symbol}: expected one mapped state record parameter`);
    if (fn.effect === 'global_state') throw new Error(`unmodeled global state in ${fn.symbol}`);
    const parameter = fn.params[0];
    if (parameter.type.kind !== 'Record')
      throw new Error(`${fn.symbol}: unsupported parameter ${parameter.name}, expected a mapped record`);
    const mappings = new Map<string, string>();
    for (const [alias, sourcePath] of spec.fields) {
      const path = spec.recordState ? `${parameter.name}.${sourcePath}` : sourcePath;
      const [root, member] = path.split('.');
      if (root !== parameter.name) continue;
      const field = parameter.type.fields[member];
      if (!field || !compatible(field, spec.initial[alias]))
        throw new Error(`incompatible or missing scalar field ${path} in ${fn.symbol}`);
      mappings.set(path, alias);
      seenFields.add(alias);
    }
    if (!mappings.size) throw new Error(`unmapped record ${parameter.name}`);
    const instructions: Instruction[] = [
      { stmt: { kind: 'return', loc: { ...fn.loc, line: fn.loc.endLine, column: 1 } }, next: 0 }
    ];
    const first = compile(fn.body, instructions, 0);
    ops.push({
      name,
      fn,
      first,
      instructions,
      mappings,
      atomic: spec.atomic.includes(name),
      task: spec.tasks.get(name)
    });
  }
  for (const field of spec.fields.keys())
    if (!seenFields.has(field)) throw new Error(`no bound source parameter for ${field}`);
  for (const name of [...spec.atomic, ...spec.tasks.keys()])
    if (!spec.operations.includes(name)) throw new Error(`unbound operation in declaration: ${name}`);
  function mayInterfere(stmts: Stmt[]): boolean {
    const effect = (e: Expr): boolean => ['call', 'unsupported','method'].includes(e.op) || e.args.some(effect);
    return stmts.some(
      (s) =>
        (s.kind === 'assign' && s.target?.includes('.')) ||
        s.kind === 'unsupported' || s.kind==='each' ||
        (s.expr && effect(s.expr)) ||
        mayInterfere(s.body ?? []) ||
        mayInterfere(s.otherwise ?? []) ||
        mayInterfere(s.final ?? []) ||
        s.handlers?.some((h) => mayInterfere(h.body))
    );
  }
  for (const source of irs.filter((s) => files.has(s.file))) {
    if (source.diagnostics.length)
      throw new Error(source.diagnostics.map((d) => `${d.loc.file}:${d.loc.line}: ${d.message}`).join('; '));
    for (const fn of source.functions)
      if (!ops.some((o) => o.fn === fn) && (fn.effect === 'global_state' || mayInterfere(fn.body)))
        throw new Error(`unbound state modification or effect in ${fn.symbol}`);
  }
  return ops;
}

function successor(
  state: Node,
  op: Operation,
  index: number,
  fields: Map<string, string>,
  config: Config
): Node | undefined {
  let frame = state.frames[index];
  const values = { ...state.values };
  const frames = [...state.frames];
  const observe = (event: Observation['event'], loc: Loc, entry: Values): Node => ({
    values,
    frames,
    observed: { op: index, event, loc, old: entry, atomic: op.atomic }
  });
  if (!frame) {
    if (op.task && !boolean(evaluate(op.task, values, {}, fields, true))) return;
    frame = { pc: op.first, locals: Object.create(null), entry: state.values };
    frames[index] = frame;
    if (!op.atomic) return observe('entry', op.fn.loc, frame.entry);
  }
  const entry = frame.entry;
  let pc = frame.pc;
  const locals = { ...frame.locals };
  do {
    const { stmt, next, alternate } = op.instructions[pc];
    const expr = () => {
      if (!stmt.expr) throw new Error('missing source expression');
      return evaluate(stmt.expr, values, locals, fields);
    };
    let event: Observation['event'] = 'step';
    pc = next;
    switch (stmt.kind) {
      case 'select':
        if (!stmt.target?.startsWith('#selection')) throw new Error('invalid selection subject');
        locals[stmt.target] = expr();
        break;
      case 'break':
        break;
      case 'assign': {
        const target = stmt.target ?? '',
          value = expr();
        if (fields.has(target)) {
          const key = fields.get(target)!;
          const [root, member] = target.split('.');
          const record = op.fn.params.find((p) => p.name === root)?.type;
          if (
            record?.kind !== 'Record' ||
            !record.mutable ||
            !record.fields[member] ||
            !compatible(record.fields[member], value)
          )
            throw new Error(`write outside mutable scalar field type: ${target}`);
          values[key] = value;
        } else if (/^[A-Za-z_]\w*$/.test(target) && !op.fn.params.some((p) => p.name === target))
          locals[target] = value;
        else throw new Error(`unmapped assignment ${target}`);
        break;
      }
      case 'if':
        pc = boolean(expr()) ? next : alternate!;
        break;
      case 'raise':
        event = 'reject';
        break;
      case 'assert':
        if (config.asserts && !boolean(expr())) event = 'reject';
        break;
      case 'return':
        if (stmt.expr && !['null','undefined'].includes(stmt.expr.op)) expr();
        event = 'return';
        break;
      case 'expr':
        expr();
        break;
      case 'pass':
        break;
      default:
        throw new Error(`unsupported ${stmt.kind}: ${stmt.reason ?? ''}`);
    }
    if (event === 'reject' || event === 'return') {
      frames[index] = null;
      return observe(event, stmt.loc, entry);
    }
    frames[index] = { pc, locals, entry };
    if (!op.atomic) return observe('step', stmt.loc, entry);
  } while (true);
}

export function buildGraph(spec: ModuleSpec, ir: SourceIR, irs: SourceIR[], config: Config): Graph {
  const graph: Graph = { nodes: [], edges: [], operations: [], depth: 0 };
  try {
    if (spec.gaps.length) throw new Error(spec.gaps.join('; '));
    const operations = bind(spec, ir, irs);
    graph.operations = operations;
    const bounds = config.targets?.[spec.name]?.bounds ?? {};
    function checkDomain(values: Values) {
      for (const [alias, val] of Object.entries(values))
        if (typeof val === 'number') {
          const [lo, hi] = bounds[alias] ?? config.bounds;
          if (val < lo || val > hi)
            throw new Error(`state ${alias}=${val} leaves configured domain ${lo}..${hi}`);
        }
    }
    checkDomain(spec.initial);
    if (config.maxStates < 1) throw new Error('state limit 0 before initialization');
    const init: Node = {
      values: spec.initial,
      frames: operations.map(() => null),
      observed: {
        op: -1,
        event: 'init',
        loc: Object.values(spec.initOrigins)[0] ?? spec.loc,
        old: spec.initial,
        atomic: false
      }
    };
    graph.nodes.push(init);
    const ids = new Map([[JSON.stringify(init), 1]]),
      depths = [0];
    const deadline = Date.now() + config.timeoutMs;
    for (let n = 0; n < graph.nodes.length; n++) {
      if (Date.now() >= deadline) throw new Error('machine lowering timeout');
      const edges: number[][] = [];
      graph.edges.push(edges);
      for (const [index, op] of operations.entries()) {
        const targets: number[] = [];
        edges.push(targets);
        const state = graph.nodes[n];
        let next: Node | undefined;
        try {
          next = successor(state, op, index, op.mappings, config);
        } catch (error) {
          const frame = state.frames[index];
          const loc = op.instructions[frame?.pc ?? op.first]?.stmt.loc ?? op.fn.loc;
          throw new Error(`${op.fn.symbol}:${loc.line}: ${String(error)}`);
        }
        if (!next) continue;
        checkDomain(next.values);
        const key = JSON.stringify(next);
        let id = ids.get(key);
        if (!id) {
          const depth = depths[n] + 1;
          if (depth > config.maxDepth)
            throw new Error(`depth limit ${config.maxDepth} before transition closure`);
          if (ids.size >= config.maxStates)
            throw new Error(`state limit ${config.maxStates} before transition closure`);
          id = graph.nodes.push(next);
          ids.set(key, id);
          depths.push(depth);
          graph.depth = depth;
        }
        targets.push(id);
      }
    }
  } catch (error) {
    graph.gap = String(error);
  }
  return graph;
}
