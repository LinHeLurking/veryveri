import type { Expr, Fn, Loc, Type } from '../ir.js';

/** Version 1 of the native test document. SourceIR v1 function bodies keep their existing encoding. */
export interface PropertyProgram {
  version: 1;
  language: 'typescript' | 'python';
  entry: string;
  /** Absolute paths, including the specification and every resolved local dependency. */
  sources: Record<string, string>;
  functions: Fn[];
  properties: NativeProperty[];
  diagnostics: { message: string; loc: Loc }[];
}

/** Ordered instructions in the test scope. A failed ensure is distinct from a production guard. */
export interface NativeProperty {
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
