import ts from 'typescript';
import { digest } from '../../report.js';
import type { Loc } from '../../ir.js';

export class MissingSemantics extends Error {
  constructor(readonly node: ts.Node, reason: string) { super(reason); }
}

const versions = new WeakMap<ts.SourceFile, string>();
export function location(node: ts.Node): Loc {
  const file = node.getSourceFile();
  const start = file.getLineAndCharacterOfPosition(node.getStart(file));
  const end = file.getLineAndCharacterOfPosition(node.end);
  const version = versions.get(file) ?? digest(file.text);
  versions.set(file, version);
  return { file: file.fileName, version, line: start.line + 1, column: start.character + 1,
    endLine: end.line + 1, endColumn: end.character + 1 };
}

export function need<T>(value: T | undefined | null | false, node: ts.Node, reason: string): T {
  if (value === null || value === undefined || value === false) throw new MissingSemantics(node, reason);
  return value;
}

export function parse(file: string, text: string) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

export function checkSyntax(source: ts.SourceFile) {
  const diag = (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics[0];
  if (diag) throw new MissingSemantics(source, ts.flattenDiagnosticMessageText(diag.messageText, '\n'));
}

// Structural patterns describe the supported syntax at an individual evaluation step.
// Compare AST children including operators, so trivia cannot change a match. Captures
// are validated by the caller. $callback is only a deferred, unevaluated arrow body.
export type Captures = Record<string, ts.Node>;
function match(node: ts.Node, pattern: ts.Node, captures: Captures): boolean {
  if (ts.isIdentifier(pattern) && pattern.text.startsWith('$')) {
    if (pattern.text === '$callback') return ts.isArrowFunction(node);
    captures[pattern.text] = node;
    return true;
  }
  if (node.kind !== pattern.kind) return false;
  const children = (n: ts.Node) => {
    const result: ts.Node[] = [];
    ts.forEachChild(n, child => { result.push(child); });
    return result;
  };
  const left = children(node), right = children(pattern);
  if (ts.isIdentifier(node) && ts.isIdentifier(pattern)) return node.text === pattern.text;
  if (ts.isLiteralExpression(node) && ts.isLiteralExpression(pattern)) return node.text === pattern.text;
  if (ts.isPrefixUnaryExpression(node) && ts.isPrefixUnaryExpression(pattern) && node.operator !== pattern.operator) return false;
  if ('isTypeOnly' in node && 'isTypeOnly' in pattern && node.isTypeOnly !== pattern.isTypeOnly) return false;
  // Declaration-list flags distinguish const/let/var, which are absent among AST children.
  if (ts.isVariableDeclarationList(node) && ts.isVariableDeclarationList(pattern) &&
      (node.flags & ts.NodeFlags.BlockScoped) !== (pattern.flags & ts.NodeFlags.BlockScoped)) return false;
  return left.length === right.length && left.every((child, i) => match(child, right[i], captures));
}

const patterns = new Map<string, ts.Statement>();
export function matches(node: ts.Node, text: string): Captures | undefined {
  let pattern = patterns.get(text);
  if (!pattern) {
    const source = parse('pattern.ts', text);
    checkSyntax(source);
    if (source.statements.length !== 1) throw Error('Invalid scheduler statement pattern');
    pattern = source.statements[0];
    patterns.set(text, pattern);
  }
  const captures: Captures = {};
  return match(node, pattern, captures) ? captures : undefined;
}

export function memberMatches(node: ts.ClassElement, text: string): boolean {
  const source = parse('pattern.ts', `class Example { ${text} }`);
  checkSyntax(source);
  const cls = source.statements[0] as ts.ClassDeclaration;
  return match(node, cls.members[0], {});
}

export function statement(node: ts.Node, text: string, reason: string) {
  return need(matches(node, text), node, reason);
}

export function plainArrow(node: ts.Node, parameterNames: string[]) {
  const arrow = need(ts.isArrowFunction(node) && node, node, 'expected a source-bound arrow callback');
  need(!arrow.modifiers?.length && arrow.parameters.length === parameterNames.length &&
    arrow.parameters.every((p, i) => ts.isIdentifier(p.name) && p.name.text === parameterNames[i] &&
      !p.initializer && !p.dotDotDotToken && !p.modifiers?.length), node, 'unsupported callback parameters or async semantics');
  return arrow;
}

export function block(node: ts.Node, params: string[], length: number, reason: string) {
  const body = plainArrow(node, params).body;
  need(ts.isBlock(body) && body.statements.length === length, body, reason);
  return (body as ts.Block).statements;
}
