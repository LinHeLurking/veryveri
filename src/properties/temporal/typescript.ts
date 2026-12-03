import { readFileSync, statSync } from 'node:fs';
import { resolveSourceImport } from '../../runtime/source-path.js';
import path from 'node:path';
import ts from 'typescript';
import type { Expr, Loc } from '../../ir.js';
import type { Scalar } from '../../machine/spec.js';
import { emptyModel } from './model.js';
import type { Model, Registration } from './model.js';

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
function loc(n: ts.Node): Loc {
  const sf = n.getSourceFile(),
    from = sf.getLineAndCharacterOfPosition(n.getStart()),
    to = sf.getLineAndCharacterOfPosition(n.end);
  return {
    file: sf.fileName,
    line: from.line + 1,
    column: from.character + 1,
    endLine: to.line + 1,
    endColumn: to.character + 1,
  };
}
function properties(n: ts.Expression): Map<string, ts.Expression> {
  check(ts.isObjectLiteralExpression(n), 'expected a plain object literal');
  const fields = new Map<string, ts.Expression>();
  for (const prop of n.properties) {
    check(
      ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && !fields.has(prop.name.text),
      'expected unique named value fields',
    );
    fields.set(prop.name.text, prop.initializer);
  }
  return fields;
}
function scalar(n: ts.Expression): Scalar {
  if (ts.isStringLiteral(n)) return n.text;
  if (n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword)
    return n.kind === ts.SyntaxKind.TrueKeyword;
  if (ts.isBigIntLiteral(n) && /^\d+n$/.test(n.text)) return Number(n.text.slice(0, -1));
  if (
    ts.isPrefixUnaryExpression(n) &&
    n.operator === ts.SyntaxKind.MinusToken &&
    ts.isBigIntLiteral(n.operand)
  )
    return -Number(n.operand.text.slice(0, -1));
  throw Error('expected a Boolean, string or bigint literal');
}
function inertData(n: ts.Expression): boolean {
  if (ts.isArrayLiteralExpression(n)) return n.elements.every(inertData);
  if (ts.isObjectLiteralExpression(n)) return [...properties(n).values()].every(inertData);
  if (ts.isPrefixUnaryExpression(n))
    return (
      n.operator === ts.SyntaxKind.MinusToken &&
      (ts.isNumericLiteral(n.operand) || ts.isBigIntLiteral(n.operand))
    );
  return (
    ts.isStringLiteral(n) ||
    ts.isBigIntLiteral(n) ||
    ts.isNumericLiteral(n) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(n.kind)
  );
}
const operators: Record<string, string> = {
  '===': '==',
  '!==': '!=',
  '&&': 'and',
  '||': 'or',
  '+': '+',
  '-': '-',
  '*': '*',
  '<': '<',
  '<=': '<=',
  '>': '>',
  '>=': '>=',
};
function predicate(fn: ts.Expression): Expr {
  check(
    ts.isArrowFunction(fn) && !fn.modifiers?.length && fn.parameters.length === 1,
    'expected a single-argument state arrow',
  );
  const p = fn.parameters[0];
  check(
    ts.isIdentifier(p.name) &&
      !p.initializer &&
      !p.dotDotDotToken &&
      !p.modifiers?.length &&
      !ts.isBlock(fn.body),
    'expected a scalar state expression',
  );
  const parameter = p.name.text;
  function expr(n: ts.Expression): Expr {
    if (ts.isParenthesizedExpression(n)) return expr(n.expression);
    const at = loc(n);
    if (
      ts.isPropertyAccessExpression(n) &&
      !n.questionDotToken &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === parameter
    )
      return { op: 'var', value: n.name.text, args: [], loc: at };
    if (ts.isBinaryExpression(n)) {
      const token = n.operatorToken.getText();
      check(Object.hasOwn(operators, token), 'unsupported model predicate operator ' + token);
      return { op: operators[token], args: [expr(n.left), expr(n.right)], loc: at };
    }
    if (
      ts.isPrefixUnaryExpression(n) &&
      [ts.SyntaxKind.ExclamationToken, ts.SyntaxKind.MinusToken].includes(n.operator)
    )
      return {
        op: n.operator === ts.SyntaxKind.MinusToken ? 'neg' : 'not',
        args: [expr(n.operand)],
        loc: at,
      };
    const value = scalar(n);
    if (typeof value === 'number') return { op: 'int', value: String(value), args: [], loc: at };
    return { op: typeof value === 'string' ? 'str' : 'bool', value, args: [], loc: at };
  }
  return expr(fn.body);
}

export function collectTS(file: string, snapshots: Map<string, string>): Registration | null {
  const modules = new Map<string, ts.SourceFile>();
  const load = (f: string) => {
    let sf = modules.get(f);
    if (!sf) {
      sf = ts.createSourceFile(f, snapshots.get(f) ?? readFileSync(f, 'utf8'), ts.ScriptTarget.ES2022, true);
      modules.set(f, sf);
    }
    return sf;
  };
  const source = load(file),
    aliases = new Set<string>();
  for (const s of source.statements) {
    if (
      !ts.isImportDeclaration(s) ||
      !ts.isStringLiteral(s.moduleSpecifier) ||
      s.moduleSpecifier.text !== 'veryveri'
    )
      continue;
    const clause = s.importClause,
      names = clause?.namedBindings;
    if (!clause?.isTypeOnly && names && ts.isNamedImports(names))
      for (const n of names.elements)
        if (!n.isTypeOnly && (n.propertyName ?? n.name).text === 'v') aliases.add(n.name.text);
  }
  const method = (n: ts.Expression) =>
    ts.isCallExpression(n) &&
    !n.questionDotToken &&
    ts.isPropertyAccessExpression(n.expression) &&
    !n.expression.questionDotToken &&
    ts.isIdentifier(n.expression.expression) &&
    aliases.has(n.expression.expression.text)
      ? n.expression.name.text
      : undefined;
  const contexts = source.statements.filter(
    (s): s is ts.ExpressionStatement => ts.isExpressionStatement(s) && method(s.expression) === 'model',
  );
  if (!contexts.length) return null;
  const resolveImport = (sf: ts.SourceFile, s: ts.ImportDeclaration) => {
    check(
      ts.isStringLiteral(s.moduleSpecifier) && /^\.{1,2}\//.test(s.moduleSpecifier.text),
      'expected a relative source import',
    );
    const sourcePath = resolveSourceImport(
      s.moduleSpecifier.text,
      sf.fileName,
      (f) =>
        snapshots.has(path.relative(process.cwd(), f)) || !!statSync(f, { throwIfNoEntry: false })?.isFile(),
    );
    check(sourcePath, 'unresolved source import ' + s.moduleSpecifier.text);
    return load(path.relative(process.cwd(), sourcePath));
  };
  function operation(name: string): string {
    const matches: ts.FunctionDeclaration[] = [];
    for (const s of source.statements) {
      if (ts.isFunctionDeclaration(s) && s.name?.text === name) matches.push(s);
      if (!ts.isImportDeclaration(s)) continue;
      const clause = s.importClause,
        names = clause?.namedBindings;
      if (clause?.isTypeOnly || !names || !ts.isNamedImports(names)) continue;
      for (const n of names.elements.filter((n) => !n.isTypeOnly && n.name.text === name)) {
        const target = resolveImport(source, s);
        const original = (n.propertyName ?? n.name).text;
        matches.push(
          ...target.statements.filter(
            (s): s is ts.FunctionDeclaration =>
              ts.isFunctionDeclaration(s) &&
              s.name?.text === original &&
              !!s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
              !s.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword),
          ),
        );
      }
    }
    check(matches.length === 1, `missing or ambiguous source operation ${name}`);
    const fn = matches[0],
      p = fn.parameters[0];
    check(
      fn.body &&
        !fn.asteriskToken &&
        !fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) &&
        fn.parameters.length === 1 &&
        ts.isIdentifier(p.name) &&
        !p.initializer &&
        !p.dotDotDotToken &&
        !p.questionToken,
      'expected synchronous operation with a single record parameter',
    );
    return fn.getSourceFile().fileName + '::' + fn.name!.text;
  }
  function collectModel(reg: ts.ExpressionStatement, model: Model) {
    const call = reg.expression as ts.CallExpression;
    check(call.arguments.length === 2, 'expected model options and a registration callback');
    const init = properties(call.arguments[0]),
      fn = call.arguments[1];
    check(init.size === 1 && init.has('initial'), 'expected model initial state');
    for (const [field, v] of properties(init.get('initial')!))
      model.initial.push({ field, value: scalar(v), loc: loc(v) });
    check(
      ts.isArrowFunction(fn) && !fn.parameters.length && !fn.modifiers?.length && ts.isBlock(fn.body),
      'expected synchronous model registration block',
    );
    const handles = new Set<string>();
    for (const stmt of fn.body.statements) {
      let handle: string | undefined, registration: ts.Expression;
      if (ts.isVariableStatement(stmt)) {
        const d = stmt.declarationList.declarations[0];
        check(
          stmt.declarationList.flags & ts.NodeFlags.Const &&
            stmt.declarationList.declarations.length === 1 &&
            ts.isIdentifier(d.name) &&
            d.initializer,
          'expected one const operation handle',
        );
        handle = d.name.text;
        check(
          !handles.has(handle) && !aliases.has(handle),
          'shadowed operation or verifier binding ' + handle,
        );
        registration = d.initializer;
      } else {
        check(ts.isExpressionStatement(stmt), 'unsupported model registration statement');
        registration = stmt.expression;
      }
      const name = method(registration);
      check(ts.isCallExpression(registration) && name, 'expected a verifier registration');
      const args = registration.arguments;
      if (name === 'operation') {
        check(
          args.length >= 1 && args.length <= 2 && ts.isIdentifier(args[0]),
          'expected a direct source operation',
        );
        const symbol = operation(args[0].text);
        // A later lexical declaration shadows an import throughout the callback (TDZ).
        check(
          !fn.body.statements.some(
            (s) =>
              ts.isVariableStatement(s) &&
              s.declarationList.declarations.some((d) => d.name.getText() === args[0].getText()),
          ),
          'shadowed source operation',
        );
        const opts = args[1] ? properties(args[1]) : new Map<string, ts.Expression>();
        check(
          [...opts.keys()].every((k) => ['enabled', 'atomic'].includes(k)),
          'unknown operation option',
        );
        const atomic = opts.get('atomic');
        check(
          !atomic || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(atomic.kind),
          'expected literal atomicity',
        );
        model.operations.push({
          symbol,
          handle,
          atomic: atomic?.kind === ts.SyntaxKind.TrueKeyword,
          enabled: opts.has('enabled') ? predicate(opts.get('enabled')!) : undefined,
          loc: loc(stmt),
        });
        if (handle) handles.add(handle);
      } else if (name === 'weakFair') {
        check(
          !handle && args.length === 1 && ts.isIdentifier(args[0]) && handles.has(args[0].text),
          'expected a previously registered operation handle',
        );
        model.fairness.push({ handle: args[0].text, loc: loc(stmt) });
      } else {
        check(
          !handle && ['invariant', 'leadsTo'].includes(name) && args.length === (name === 'leadsTo' ? 2 : 1),
          'unsupported model property',
        );
        const at = loc(registration);
        model.goals.push({
          name: `${name}_${at.line}_${at.column}`,
          kind: name === 'leadsTo' ? 'leads_to' : 'invariant',
          text: registration.getText(),
          loc: at,
          events: [],
          predicates: args.map(predicate),
        });
      }
    }
  }
  const models = contexts.map((s) => {
    const model = emptyModel(loc(s));
    try {
      collectModel(s, model);
    } catch (err) {
      model.gaps.push(String(err));
    }
    return model;
  });
  try {
    for (const sf of modules.values()) {
      const names = new Set<string>();
      function bind(name: string) {
        check(!names.has(name), 'duplicate module binding ' + name);
        names.add(name);
      }
      for (const s of sf.statements) {
        if (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isEmptyStatement(s)) continue;
        if (ts.isFunctionDeclaration(s) && s.name) {
          bind(s.name.text);
          continue;
        }
        if (ts.isImportDeclaration(s)) {
          const c = s.importClause,
            imports = c?.namedBindings;
          check(c && !c.name && !s.attributes && imports && ts.isNamedImports(imports), 'expected plain named imports');
          for (const n of imports.elements) bind(n.name.text);
          if (ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === 'veryveri') {
            check(
              imports.elements.every((n) => (n.propertyName ?? n.name).text === 'v'),
              'unknown verifier import',
            );
            continue;
          }
          const dep = resolveImport(sf, s);
          for (const n of imports.elements) {
            const original = (n.propertyName ?? n.name).text;
            check(
              dep.statements.some(
                (decl) =>
                  (ts.isFunctionDeclaration(decl) ||
                    ts.isInterfaceDeclaration(decl) ||
                    ts.isTypeAliasDeclaration(decl)) &&
                  decl.name?.text === original &&
                  decl.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
                  !decl.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword),
              ),
              'missing named source export ' + original,
            );
          }
          continue;
        }
        if (sf === source && ts.isExpressionStatement(s)) {
          const registration = s.expression;
          if (method(registration) === 'model') continue;
          if (ts.isCallExpression(registration) && method(registration) === 'property') {
            const args = registration.arguments;
            check(
              args.length >= 2 &&
                args.length <= 3 &&
                ts.isStringLiteral(args[0]) &&
                ts.isArrowFunction(args[1]) &&
                (!args[2] || inertData(args[2])),
              'unsupported sibling property registration',
            );
            continue;
          }
        }
        throw Error(`unbound executable statement at ${sf.fileName}:${loc(s).line}`);
      }
    }
  } catch (err) {
    for (const model of models) model.gaps.push(String(err));
  }
  return {
    models,
    sources: Object.fromEntries([...modules].map(([file, sf]) => [file, sf.text])),
    testFunctions: [],
  };
}
