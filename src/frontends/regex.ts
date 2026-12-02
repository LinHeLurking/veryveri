import ts from 'typescript';
import type { RegexSpec } from '../ir.js';

function callbackMode(
  fn: ts.ArrowFunction,
  builtin: (node: ts.Identifier) => boolean,
): RegexSpec['replacement'] {
  if (
    fn.modifiers?.length ||
    fn.parameters.some((p) => !ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken)
  )
    return;
  const params = fn.parameters.map((p) => (p.name as ts.Identifier).text);
  if (new Set(params).size !== params.length) return;
  const call = fn.body;
  if (
    !ts.isCallExpression(call) ||
    call.questionDotToken ||
    !ts.isPropertyAccessExpression(call.expression) ||
    call.expression.questionDotToken ||
    call.arguments.length !== 1
  )
    return;
  const target = call.expression;
  const arg = call.arguments[0];
  if (
    params.length === 1 &&
    ts.isStringLiteral(target.expression) &&
    target.expression.text === ' ' &&
    target.name.text === 'repeat' &&
    ts.isPropertyAccessExpression(arg) &&
    !arg.questionDotToken &&
    arg.name.text === 'length' &&
    ts.isIdentifier(arg.expression) &&
    arg.expression.text === params[0]
  )
    return 'spaces';
  if (
    params.length === 2 &&
    target.name.text === 'fromCodePoint' &&
    ts.isIdentifier(target.expression) &&
    target.expression.text === 'String' &&
    builtin(target.expression) &&
    ts.isCallExpression(arg) &&
    !arg.questionDotToken &&
    ts.isIdentifier(arg.expression) &&
    arg.expression.text === 'parseInt' &&
    builtin(arg.expression) &&
    arg.arguments.length === 2 &&
    ts.isIdentifier(arg.arguments[0]) &&
    arg.arguments[0].text === params[1] &&
    ts.isNumericLiteral(arg.arguments[1]) &&
    Number(arg.arguments[1].text) === 16
  )
    return 'hexCodePoint';
}

export function regexCall(
  node: ts.CallExpression,
  native: boolean,
  builtin: (node: ts.Identifier) => boolean,
) {
  const member = node.expression;
  if (!native || !ts.isPropertyAccessExpression(member) || member.questionDotToken) return;
  const method = member.name.text;
  const direct = method === 'test' || method === 'exec';
  if (!direct && !['split', 'match', 'replace'].includes(method)) return;
  const regex = direct ? member.expression : node.arguments[0];
  const input = direct ? node.arguments[0] : member.expression;
  if (
    !regex ||
    !ts.isRegularExpressionLiteral(regex) ||
    !input ||
    ts.isSpreadElement(input) ||
    node.arguments.length !== (method === 'replace' ? 2 : 1)
  )
    return;
  const cut = regex.text.lastIndexOf('/');
  const spec: RegexSpec = { method, pattern: regex.text.slice(1, cut), flags: regex.text.slice(cut + 1) };
  const args: ts.Expression[] = [input];
  if (method === 'replace') {
    const replacement = node.arguments[1];
    if (ts.isArrowFunction(replacement)) {
      spec.replacement = callbackMode(replacement, builtin);
      if (!spec.replacement) return;
    } else {
      spec.replacement = 'text';
      args.push(replacement);
    }
  }
  return { spec, args };
}
