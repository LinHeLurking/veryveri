import type { Expr, Fn, Loc, Type } from '../ir.js';

/** Version 1 of the native test document. SourceIR v1 function bodies keep their existing encoding. */
export interface PropertyProgram {
  version: 1;
  language: 'typescript' | 'python';
  entry: string;
  /** Absolute paths, including the specification and every resolved local dependency. */
  sources: Record<string, string>;
  /** Declaration-only call targets use effect 'external', an empty body, and their source signature. */
  functions: Fn[];
  /** Value imports bound to declaration-only interfaces. Observation follows successful module initialization. */
  externalModules?: { declaration: string; loc: Loc }[];
  properties: NativeProperty[];
  /** Local translation diagnostics identify the callback name or production Fn.symbol in this entry. */
  diagnostics: { message: string; loc: Loc; property?: string; callee?: string }[];
}

/** Ordered instructions in the test scope. A failed ensure is distinct from a production guard. */
export interface NativeProperty {
  /** The user explicitly declared this property as a trust assumption. */
  unsafe?: true;
  name: string;
  loc: Loc;
  params: { name: string; type: Type }[];
  steps: PropertyStep[];
}

export type PropertyStep =
  | { kind: 'require' | 'ensure'; expr: Expr; loc: Loc }
  | { kind: 'let' | 'snapshot'; target: string; expr: Expr; loc: Loc }
  | { kind: 'unsupported'; reason: string; loc: Loc };

/** Native call expressions use the resolved Fn.symbol in value. Collection operations:
 * project(rows, field in value), indexed(sequence), cardinality(set), toSet(sequence),
 * length(sequence), nodup(sequence), tableValues(rows, field in value or absent for position).
 * every/some take [sequence, binder, predicate]. The binder stores the element type, parameter
 * name in value, and declaration location. Its scope is exactly the predicate expression.
 * Their domain is plain dense sequences of inert value records, with built-in methods.
 * The expression type describes the result. Legacy scalar expressions keep their spelling.
 * Proof obligations keep truth at an observation point separate from executable values.
 */
export interface AssertionGoal {
  property: string;
  assertion: number;
  binders: NativeProperty['params'];
  observation: 'ensure';
  predicate: Expr;
  prefix: PropertyStep[];
  loc: Loc;
}

export function assertionGoals(property: NativeProperty): AssertionGoal[] {
  return property.steps.flatMap((step, index) => step.kind === 'ensure' ? [{
    property: property.name, assertion: index, binders: property.params,
    observation: 'ensure' as const, predicate: step.expr,
    prefix: property.steps.slice(0, index), loc: step.loc,
  }] : []);
}
