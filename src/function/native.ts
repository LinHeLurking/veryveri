import ts from 'typescript';
import { dirname } from 'node:path';
import type { Expr, Fn, Stmt, Type } from '../ir.js';
import { pythonRuntime } from './python-runtime.js';

type NodeRecord = Extract<Type, { kind: 'Record' }>;

export function compilerNodeShapes(kind: number): NodeRecord[] {
  const node = (syntaxKind: number | 'other', fields: NodeRecord['fields'] = {}): NodeRecord => ({
    kind: 'Record',
    mutable: false,
    syntaxKind,
    fields,
  });
  const text: Type = { kind: 'String' };
  if ([ts.SyntaxKind.Identifier, ts.SyntaxKind.PrivateIdentifier, ts.SyntaxKind.StringLiteral].includes(kind))
    return [node(kind, { text })];
  if (kind === ts.SyntaxKind.ExpressionStatement)
    return [node(kind, { expression: node('other') })];
  if (kind === ts.SyntaxKind.ConditionalExpression)
    return [node(kind, { condition: node('other'), whenTrue: node('other'), whenFalse: node('other') })];
  if (kind === ts.SyntaxKind.PrefixUnaryExpression) {
    const operator: Type = {
      kind: 'Literal',
      values: [
        ts.SyntaxKind.PlusPlusToken,
        ts.SyntaxKind.MinusMinusToken,
        ts.SyntaxKind.PlusToken,
        ts.SyntaxKind.MinusToken,
        ts.SyntaxKind.TildeToken,
        ts.SyntaxKind.ExclamationToken,
      ],
    };
    return [node(kind, { operator, operand: node('other') })];
  }
  if (kind === ts.SyntaxKind.PropertyAccessExpression) {
    const name = node('other', {
      text,
      kind: { kind: 'Literal', values: [ts.SyntaxKind.Identifier, ts.SyntaxKind.PrivateIdentifier] },
    });
    return [
      node(kind, { name, questionDotToken: { kind: 'Undefined' } }),
      node(kind, { name, questionDotToken: node(ts.SyntaxKind.QuestionDotToken) }),
    ];
  }
  return [node(kind)];
}

// The compiler enum is contiguous, with Count as its sentinel upper bound.
export const syntaxKindCount = ts.SyntaxKind.Count;

// Split only the AST classes inspected at each finite field path. A residual
// record excludes the inspected constructors and leaves its other fields unknown.
export function pythonNodeShapes(
  path: string,
  inspected: Map<string, Set<string>>,
  declared: string[] | undefined,
  limit: number,
): NodeRecord[] | undefined {
  const kinds = declared ?? [...(inspected.get(path) ?? [])];
  const rows: NodeRecord[] = [];
  const text: Type = { kind: 'String' };
  const record = (kind: string, fields: NodeRecord['fields']): NodeRecord => ({
    kind: 'Record',
    astClass: kind,
    mutable: false,
    fields,
  });
  const nested = (field: string, allowed?: string[]) =>
    pythonNodeShapes(path + '.' + field, inspected, allowed, limit);

  for (const kind of kinds) {
    if (kind === 'Name') rows.push(record(kind, { id: text }));
    else if (kind === 'Attribute') {
      const children = nested('value');
      if (!children) return;
      for (const value of children) rows.push(record(kind, { attr: text, value }));
    } else if (kind === 'IfExp') {
      const conditions = nested('test'), yes = nested('body'), no = nested('orelse');
      if (!conditions || !yes || !no || conditions.length * yes.length * no.length > limit) return;
      for (const test of conditions) for (const body of yes) for (const orelse of no)
        rows.push(record(kind, { test, body, orelse }));
    } else if (kind === 'UnaryOp') {
      const operators = nested('op', ['USub', 'UAdd', 'Not', 'Invert']);
      const operands = nested('operand');
      if (!operators || !operands || operators.length * operands.length > limit) return;
      for (const op of operators) for (const operand of operands) rows.push(record(kind, { op, operand }));
    } else if (kind === 'Tuple')
      rows.push(record(kind, { elts: { kind: 'Seq', items: [{ kind: 'Unknown' }], pythonList: true } }));
    else if (kind === 'Constant' && inspected.has(path + '.value')) {
      // Bytes, tuples, frozen sets, complex numbers and Ellipsis have none of
      // the primitive runtime tags in this list. Their payloads stay opaque.
      for (const value of [
        { kind: 'Null' },
        { kind: 'Bool' },
        { kind: 'Int' },
        { kind: 'Float64' },
        { kind: 'String' },
        { kind: 'RuntimeTag', tag: 'object' },
      ] as const)
        rows.push(record(kind, { value }));
    } else if (kind === 'Expr' || kind === 'Return') {
      const children = nested('value');
      if (!children) return;
      for (const value of children) rows.push(record(kind, { value }));
      if (kind === 'Return') rows.push(record(kind, { value: { kind: 'Null' } }));
    } else if (['FunctionDef', 'AsyncFunctionDef', 'ClassDef'].includes(kind))
      rows.push(record(kind, { name: text }));
    else rows.push(record(kind, {}));
    if (rows.length > limit) return;
  }
  if (!declared) rows.push({ ...record('Other', {}), excludedAstClasses: kinds });
  return rows.length <= limit ? rows : undefined;
}

export function compilerEnumValue(name: string, member: string): number | undefined {
  const values =
    name === 'SyntaxKind' ? ts.SyntaxKind : name === 'ScriptTarget' ? ts.ScriptTarget : undefined;
  if (!values || !Object.hasOwn(values, member)) return;
  const value = (values as Record<string, number | string>)[member];
  return typeof value === 'number' ? value : undefined;
}

// One exact entry path can evaluate concrete-only native operations. Its complement
// retains the original symbolic inputs, including inputs outside the contract.
export function nativeInputLiterals(fn: Fn): Map<string, Expr> {
  const hints = new Map<string, Expr>();
  const concrete = new Set(['sha256Hex', 'pathParent', 'parseAst', 'regex']);
  const needsLiteral = (e: Expr): boolean => concrete.has(e.op) || e.args.some(needsLiteral);
  function inBody(s: Stmt): boolean {
    if (s.expr && needsLiteral(s.expr)) return true;
    return [s.body, s.otherwise, s.final, ...(s.handlers ?? []).map((h) => h.body)].some((stmts) =>
      stmts?.some(inBody),
    );
  }
  function collect(e: Expr) {
    if (e.op === 'and') {
      for (const child of e.args) collect(child);
      return;
    }
    if (e.op !== '==' || e.args.length !== 2) return;
    const [param, lit] = e.args[0].op === 'var' ? e.args : [e.args[1], e.args[0]];
    if (param.op === 'var' && lit.op === 'str' && typeof lit.value === 'string')
      hints.set(String(param.value), lit);
  }
  if (fn.clauses.some((c) => c.kind === 'require') && fn.body.some(inBody))
    for (const c of fn.clauses) if (c.kind === 'require') collect(c.expr);
  return hints;
}

const parentWorker = `import json,pathlib,sys
print(json.dumps(str(pathlib.Path(json.load(sys.stdin)).parent)))`;
export function nativeParent(path: string, python: boolean): string | undefined {
  return python ? pythonRuntime<string>(parentWorker, path) : dirname(path);
}
