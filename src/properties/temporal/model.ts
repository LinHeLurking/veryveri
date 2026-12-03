import type { Expr, Loc } from '../../ir.js';
import type { Goal, ModuleSpec, Scalar } from '../../machine/spec.js';
import { int } from '../../machine/spec.js';

/** Parsed from registration calls. Operation symbols always identify a source declaration. */
export interface Model {
  loc: Loc;
  initial: { field: string; value: Scalar; loc: Loc }[];
  operations: { symbol: string; handle?: string; atomic: boolean; enabled?: Expr; loc: Loc }[];
  fairness: { handle: string; loc: Loc }[];
  goals: Goal[];
  gaps: string[];
}
export interface Registration {
  models: Model[];
  sources: Record<string, string>;
  /** Recognized declarative test functions do not run as machine operations. */
  testFunctions: string[];
}
export function emptyModel(loc: Loc): Model {
  return { loc, initial: [], operations: [], fairness: [], goals: [], gaps: [] };
}

/** TLC predicates must have the same scalar operators and types as their host expressions. */
function sort(expr: Expr, initial: Record<string, Scalar>): string {
  const args = expr.args.map((arg) => sort(arg, initial));
  switch (expr.op) {
    case 'var': {
      const field = String(expr.value);
      if (!Object.hasOwn(initial, field)) throw Error(`unbound predicate field ${field}`);
      return typeof initial[field];
    }
    case 'int':
      int(Number(expr.value));
      return 'number';
    case 'str':
      return 'string';
    case 'bool':
      return 'boolean';
    case '==':
    case '!=':
      if (args[0] === args[1]) return 'boolean';
      break;
    case '+':
    case '-':
    case '*':
    case 'neg':
      if (args.every((a) => a === 'number')) return 'number';
      break;
    case '<':
    case '<=':
    case '>':
    case '>=':
      if (args.every((a) => a === 'number')) return 'boolean';
      break;
    case 'and':
    case 'or':
    case 'not':
      if (args.every((a) => a === 'boolean')) return 'boolean';
      break;
  }
  throw Error(`unsupported predicate operand types for ${expr.op}`);
}

export function lowerModel(model: Model): ModuleSpec {
  const initial = Object.fromEntries(model.initial.map((i) => [i.field, i.value]));
  const gaps = [...model.gaps];
  for (const field of model.initial) {
    // The graph stores frames and field values in JS objects.
    if (!/^[a-zA-Z_]\w*$/.test(field.field) || field.field in Object.prototype)
      gaps.push(`unsupported record field ${field.field}`);
    if (typeof field.value === 'number') {
      try {
        int(field.value);
      } catch (err) {
        gaps.push(String(err));
      }
    }
  }
  if (!model.initial.length || Object.keys(initial).length !== model.initial.length)
    gaps.push('expected unique scalar initial fields');
  if (!model.operations.length) gaps.push('expected source-bound operations');
  const tasks = new Map<string, Expr>();
  const handles = new Map<string, string>();
  for (const op of model.operations) {
    if (op.enabled) tasks.set(op.symbol, op.enabled);
    if (op.handle) {
      if (handles.has(op.handle)) gaps.push(`rebound operation handle ${op.handle}`);
      handles.set(op.handle, op.symbol);
    }
  }
  const weakFair = new Set<string>();
  for (const f of model.fairness) {
    const symbol = handles.get(f.handle);
    if (!symbol) gaps.push(`unbound fairness handle ${f.handle}`);
    else weakFair.add(symbol);
  }
  for (const predicate of [...tasks.values(), ...model.goals.flatMap((g) => g.predicates)]) {
    try {
      if (sort(predicate, initial) !== 'boolean') throw Error('expected Boolean predicate');
    } catch (err) {
      gaps.push(String(err));
    }
  }
  return {
    name: `Model_${model.loc.line}_${model.loc.column}`,
    loc: model.loc,
    intent: 'bounded_proved',
    recordState: true,
    operations: model.operations.map((op) => op.symbol),
    atomic: model.operations.filter((op) => op.atomic).map((op) => op.symbol),
    fields: new Map(model.initial.map((i) => [i.field, i.field])),
    initial,
    tasks,
    weakFair,
    goals: model.goals,
    gaps,
    origins: [model.loc, ...model.initial, ...model.operations, ...model.fairness].map((item) =>
      'loc' in item ? item.loc : item,
    ),
    initOrigins: Object.fromEntries(model.initial.map((i) => [i.field, i.loc])),
  };
}
