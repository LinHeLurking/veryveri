import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describeType } from '../frontends/ts-types.js';
import { resolveSourceImport } from '../runtime/source-path.js';
import type { Expr, Fn, Loc, Stmt, Type } from '../ir.js';
import type { NativeProperty, PropertyProgram, PropertyStep } from './ir.js';

type Scope = Map<ts.Symbol, Type>;
type Definition = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;
const bool: Type = { kind: 'Bool' };
const int: Type = { kind: 'Int' };
const operators = new Map(
  Object.entries({
    '+': '+',
    '-': '-',
    '*': '*',
    '===': '==',
    '!==': '!=',
    '<': '<',
    '<=': '<=',
    '>': '>',
    '>=': '>=',
    '&&': 'and',
    '||': 'or',
  }),
);

function location(node: ts.Node): Loc {
  const sf = node.getSourceFile();
  const start = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const end = sf.getLineAndCharacterOfPosition(node.end);
  return {
    file: path.resolve(sf.fileName),
    line: start.line + 1,
    column: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1,
  };
}

class Unsupported extends Error {
  constructor(
    readonly node: ts.Node,
    message: string,
  ) {
    super(message);
  }
}
function reject(node: ts.Node, message: string): never {
  throw new Unsupported(node, message);
}
function plainType(type: Type): boolean {
  switch (type.kind) {
    case 'Int':
    case 'String':
    case 'Bool':
    case 'Float64':
    case 'Literal':
      return true;
    case 'Record':
      return Object.values(type.fields).every(plainType);
    case 'Seq':
      return !type.elements && type.items.length === 1 && plainType(type.items[0]);
    default:
      return false;
  }
}
function scalar(type: Type | undefined): boolean {
  return !!type && ['Int', 'Bool', 'String', 'Literal', 'Float64'].includes(type.kind);
}
function keyField(type: Type | undefined, name: string): Type | undefined {
  if (type?.kind !== 'Record' || !Object.hasOwn(type.fields, name)) return;
  const field = type.fields[name];
  // SameValueZero and strict equality can disagree on NaN.
  if (scalar(field) && field.kind !== 'Float64') return field;
}
function expr(node: ts.Node, op: string, args: Expr[], type: Type, value?: string | boolean): Expr {
  return { op, args, type, loc: location(node), ...(value === undefined ? {} : { value }) };
}
function simpleParams(params: readonly ts.ParameterDeclaration[]): boolean {
  return params.every(
    (p) =>
      ts.isIdentifier(p.name) &&
      !p.initializer &&
      !p.questionToken &&
      !p.dotDotDotToken &&
      !p.modifiers?.length,
  );
}
function callback(node: ts.Node | undefined, arity: number): ts.ArrowFunction | undefined {
  if (
    node &&
    ts.isArrowFunction(node) &&
    !node.modifiers?.length &&
    !node.typeParameters &&
    node.parameters.length === arity &&
    simpleParams(node.parameters)
  )
    return node;
}
function callbackResult(fn: ts.ArrowFunction): ts.Expression | undefined {
  if (!ts.isBlock(fn.body)) return fn.body;
  const [ret, ...rest] = fn.body.statements;
  if (ret && !rest.length && ts.isReturnStatement(ret)) return ret.expression;
}
function pureData(node: ts.Expression): boolean {
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node))
    return pureData(node.expression);
  if (
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node) ||
    ts.isBigIntLiteral(node) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind)
  )
    return true;
  if (ts.isPrefixUnaryExpression(node))
    return (
      node.operator === ts.SyntaxKind.MinusToken &&
      (ts.isNumericLiteral(node.operand) || ts.isBigIntLiteral(node.operand))
    );
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(pureData);
  if (ts.isObjectLiteralExpression(node))
    return node.properties.every(
      (p) =>
        ts.isPropertyAssignment(p) &&
        (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
        p.name.text !== '__proto__' &&
        pureData(p.initializer),
    );
  return false;
}

class Collector {
  readonly program: PropertyProgram;
  private readonly checker: ts.TypeChecker;
  private readonly sources = new Set<ts.SourceFile>();
  private readonly functions = new Map<Definition, Fn>();
  // For an unaliased local collection, store exactly its supported observation.
  // The assignment stays at the constructor site so its operand is evaluated eagerly.
  private readonly observedCollections = new Map<ts.Symbol, 'size' | 'values'>();
  private readonly active = new Set<Definition>();
  private readonly moduleErrors: PropertyStep[] = [];
  constructor(
    private readonly compiler: ts.Program,
    entry: string,
  ) {
    this.checker = compiler.getTypeChecker();
    this.program = {
      version: 1,
      language: 'typescript',
      entry,
      sources: Object.create(null),
      functions: [],
      properties: [],
      diagnostics: [],
    };
  }
  private symbol(node: ts.Node) {
    return this.checker.getSymbolAtLocation(node);
  }
  private bound(node: ts.Node | undefined, decl: ts.Node): boolean {
    return !!node && ts.isIdentifier(node) && this.symbol(node) === this.symbol(decl) && !!this.symbol(decl);
  }
  private type(node: ts.Node) {
    return describeType(this.checker, this.checker.getTypeAtLocation(node), node);
  }
  private builtin(node: ts.Node, name: string): boolean {
    const symbol = this.symbol(node);
    return (
      ts.isIdentifier(node) &&
      symbol?.name === name &&
      !!symbol.declarations?.length &&
      symbol.declarations.every((d) => this.compiler.isSourceFileDefaultLibrary(d.getSourceFile()))
    );
  }
  private method(
    node: ts.Node | undefined,
    name: string,
    arity: number,
  ): (ts.CallExpression & { expression: ts.PropertyAccessExpression }) | undefined {
    if (
      node &&
      ts.isCallExpression(node) &&
      !node.questionDotToken &&
      node.arguments.length === arity &&
      ts.isPropertyAccessExpression(node.expression) &&
      !node.expression.questionDotToken &&
      this.builtin(node.expression.name, name)
    )
      return node as ts.CallExpression & { expression: ts.PropertyAccessExpression };
  }
  private api(call: ts.CallExpression): string | undefined {
    const member = call.expression;
    if (
      call.questionDotToken ||
      !ts.isPropertyAccessExpression(member) ||
      member.questionDotToken ||
      !ts.isIdentifier(member.expression)
    )
      return;
    const decl = this.symbol(member.expression)?.declarations?.[0];
    if (
      !decl ||
      !ts.isImportSpecifier(decl) ||
      decl.isTypeOnly ||
      decl.parent.parent.isTypeOnly ||
      (decl.propertyName ?? decl.name).text !== 'v'
    )
      return;
    const spec = decl.parent.parent.parent.moduleSpecifier;
    if (ts.isStringLiteral(spec) && spec.text === 'veryveri') return member.name.text;
  }
  private diagnostic(node: ts.Node, message: string) {
    const loc = location(node);
    this.program.diagnostics.push({ message, loc });
    return { kind: 'unsupported' as const, reason: message, loc };
  }
  private problem(error: unknown) {
    if (!(error instanceof Unsupported)) throw error;
    return this.diagnostic(error.node, error.message);
  }
  private collectImport(spec: ts.Expression, source: ts.SourceFile) {
    const expected = ts.isStringLiteralLike(spec) && resolveSourceImport(spec.text, source.fileName);
    const file = expected && this.compiler.getSourceFile(expected);
    const declared = this.symbol(spec)?.declarations?.find(ts.isSourceFile);
    if (!file || file.isDeclarationFile || (declared && declared !== file)) {
      this.moduleErrors.push(this.diagnostic(spec, `Unmodeled module ${spec.getText()}`));
      return;
    }
    this.collectModule(file);
  }
  private collectModule(sf: ts.SourceFile) {
    if (this.sources.has(sf)) return;
    this.sources.add(sf);
    this.program.sources[path.resolve(sf.fileName)] = sf.text;
    // TypeScript omits diagnostics covered by these directives. Such a module
    // can't supply the checked host types required by the symbolic translation.
    if (/(?:\/\/\/?|\/\*+|^\s*\*)\s*@ts-(?:nocheck|ignore|expect-error)\b/m.test(sf.text)) {
      this.moduleErrors.push(this.diagnostic(sf, 'Type-check suppression in a symbolic source module'));
    }
    for (const s of sf.statements) {
      if (ts.isExportDeclaration(s) || ts.isImportDeclaration(s)) {
        const spec = s.moduleSpecifier;
        if (!spec) continue;
        if (ts.isStringLiteral(spec) && spec.text === 'veryveri' && ts.isImportDeclaration(s)) continue;
        this.collectImport(spec, sf);
        continue;
      }
      if (
        ts.isFunctionDeclaration(s) ||
        ts.isTypeAliasDeclaration(s) ||
        ts.isInterfaceDeclaration(s) ||
        ts.isEmptyStatement(s)
      )
        continue;
      if (
        ts.isVariableStatement(s) &&
        s.declarationList.flags & ts.NodeFlags.Const &&
        s.declarationList.declarations.every(
          (d) =>
            ts.isIdentifier(d.name) &&
            d.initializer &&
            (ts.isArrowFunction(d.initializer) ||
              ts.isFunctionExpression(d.initializer) ||
              pureData(d.initializer)),
        )
      )
        continue;
      if (ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)) {
        const call = s.expression;
        const name = this.api(call);
        if (name === 'property' || name === 'model') {
          // Registration options are evaluated during module initialization. Dynamic
          // finite domains can run concretely, but can also mutate globals.
          if (
            name === 'property' &&
            (!call.arguments[0] ||
              !ts.isStringLiteralLike(call.arguments[0]) ||
              !call.arguments[1] ||
              !(ts.isArrowFunction(call.arguments[1]) || ts.isFunctionExpression(call.arguments[1])) ||
              call.arguments.slice(2).some((a) => !pureData(a)))
          ) {
            this.moduleErrors.push(
              this.diagnostic(s, 'Symbolic checking requires inert registration arguments'),
            );
          }
          if (name === 'model' && call.arguments.some((a) => !ts.isArrowFunction(a) && !pureData(a)))
            this.moduleErrors.push(this.diagnostic(s, 'Unmodeled model registration arguments'));
          continue;
        }
      }
      this.moduleErrors.push(this.diagnostic(s, 'Unmodeled module initialization or effect'));
    }
    // Literal dynamic imports can be reached during concrete replay even when their
    // enclosing function has no symbolic lowering. Archive their source as well.
    const dynamicImports = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0]
      ) {
        this.collectImport(node.arguments[0], sf);
      }
      ts.forEachChild(node, dynamicImports);
    };
    dynamicImports(sf);
    for (const diagnostic of [
      ...this.compiler.getSyntacticDiagnostics(sf),
      ...this.compiler.getSemanticDiagnostics(sf),
    ]) {
      const at = diagnostic.start ?? 0;
      const start = sf.getLineAndCharacterOfPosition(at);
      const end = sf.getLineAndCharacterOfPosition(at + (diagnostic.length ?? 0));
      const loc = {
        file: path.resolve(sf.fileName),
        line: start.line + 1,
        column: start.character + 1,
        endLine: end.line + 1,
        endColumn: end.character + 1,
      };
      const message = `TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`;
      this.program.diagnostics.push({ message, loc });
      this.moduleErrors.push({ kind: 'unsupported', reason: message, loc });
    }
  }
  run(sf: ts.SourceFile) {
    this.collectModule(sf);
    for (const statement of sf.statements) {
      if (
        ts.isExpressionStatement(statement) &&
        ts.isCallExpression(statement.expression) &&
        this.api(statement.expression) === 'property'
      )
        this.property(statement.expression);
    }
    const names = new Set<string>();
    for (const p of this.program.properties) {
      if (names.has(p.name)) this.moduleErrors.push(this.diagnostic(sf, `Duplicate property name ${p.name}`));
      names.add(p.name);
    }
    for (const p of this.program.properties) p.steps.unshift(...this.moduleErrors);
    return this.program;
  }
  private parameters(params: readonly ts.ParameterDeclaration[], scope: Scope) {
    if (!simpleParams(params)) reject(params[0], 'Only simple required typed parameters are supported');
    return params.map((p) => {
      const type = this.type(p);
      scope.set(this.symbol(p.name)!, type);
      return { name: p.name.getText(), type };
    });
  }
  private binding(statement: ts.VariableStatement, scope: Scope) {
    const list = statement.declarationList;
    const d = list.declarations[0];
    if (
      !(list.flags & ts.NodeFlags.Const) ||
      list.declarations.length !== 1 ||
      !ts.isIdentifier(d.name) ||
      !d.initializer
    )
      reject(statement, 'Expected one initialized const binding');
    const shadow = [...scope.keys()].some((s) => s.name === d.name.getText());
    if (shadow) reject(d, 'Shadowed local binding');
    return { name: d.name.text, symbol: this.symbol(d.name)!, init: d.initializer };
  }
  private initializer(node: ts.Expression, symbol: ts.Symbol, scope: Scope): Expr {
    if (ts.isNewExpression(node)) {
      if (this.builtin(node.expression, 'Set')) {
        const value = this.cardinality(node, node, scope);
        this.observedCollections.set(symbol, 'size');
        return value;
      }
      if (this.builtin(node.expression, 'Map')) {
        const value = this.tableContents(node, node, scope);
        this.observedCollections.set(symbol, 'values');
        return value;
      }
    }
    return this.lower(node, scope);
  }
  private observed(node: ts.Expression, view: 'size' | 'values', scope: Scope): Expr | undefined {
    if (!ts.isIdentifier(node)) return;
    const symbol = this.symbol(node);
    const type = symbol && scope.get(symbol);
    if (symbol && type && this.observedCollections.get(symbol) === view)
      return expr(node, 'var', [], type, node.text);
  }
  private property(call: ts.CallExpression) {
    const [name, body] = call.arguments;
    if (
      !name ||
      !ts.isStringLiteralLike(name) ||
      !body ||
      !(ts.isArrowFunction(body) || ts.isFunctionExpression(body))
    ) {
      this.moduleErrors.push(
        this.diagnostic(call, 'Expected literal property name and typed function callback'),
      );
      return;
    }
    const p: NativeProperty = { name: name.text, params: [], loc: location(call), steps: [] };
    this.program.properties.push(p);
    const scope: Scope = new Map();
    try {
      if (call.arguments.length > 3 || body.modifiers?.length || body.asteriskToken || body.typeParameters)
        reject(body, 'Unsupported property callback signature');
      p.params = this.parameters(body.parameters, scope);
      if (p.params.some((param) => !plainType(param.type)))
        reject(body, 'Unsupported input type for symbolic checking');
    } catch (err) {
      p.steps.push(this.problem(err));
    }
    if (!ts.isBlock(body.body)) {
      p.steps.push(this.diagnostic(body.body, 'Expected property block'));
      return;
    }
    for (const s of body.body.statements) {
      try {
        if (ts.isVariableStatement(s)) {
          const b = this.binding(s, scope);
          const snapshot =
            ts.isCallExpression(b.init) && this.api(b.init) === 'snapshot' ? b.init : undefined;
          if (snapshot && snapshot.arguments.length !== 1) reject(b.init, 'Expected one snapshot argument');
          const value = snapshot
            ? this.lower(snapshot.arguments[0], scope)
            : this.initializer(b.init, b.symbol, scope);
          p.steps.push({
            kind: snapshot ? 'snapshot' : 'let',
            target: b.name,
            expr: value,
            loc: location(s),
          });
          scope.set(b.symbol, value.type!);
        } else if (ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)) {
          const kind = this.api(s.expression);
          if ((kind !== 'require' && kind !== 'ensure') || s.expression.arguments.length !== 1)
            reject(s, 'Expected a bound v.require or v.ensure call');
          const arg = s.expression.arguments[0];
          let value: Expr;
          try {
            value = this.lower(arg, scope);
            if (value.type?.kind !== 'Bool') reject(arg, 'Expected boolean assertion');
          } catch (err) {
            const issue = this.problem(err);
            value = { op: 'unsupported', args: [], value: issue.reason, loc: issue.loc };
          }
          p.steps.push({ kind, expr: value, loc: location(s) });
        } else reject(s, 'Unsupported property statement or effect');
      } catch (err) {
        p.steps.push(this.problem(err));
      }
    }
    if (!p.steps.some((step) => step.kind === 'ensure'))
      p.steps.push(this.diagnostic(body, 'Property has no bound v.ensure observation'));
  }
  private fn(node: Definition): Fn {
    if (this.active.has(node)) reject(node, 'Recursive call has no checked termination model');
    const prior = this.functions.get(node);
    if (prior) return prior;
    const sf = node.getSourceFile();
    let name: string;
    if (ts.isFunctionDeclaration(node) && node.parent === sf && node.name) name = node.name.text;
    else if (
      ts.isVariableDeclaration(node.parent) &&
      ts.isIdentifier(node.parent.name) &&
      ts.isVariableDeclarationList(node.parent.parent) &&
      node.parent.parent.flags & ts.NodeFlags.Const &&
      node.parent.parent.parent.parent === sf
    )
      name = node.parent.name.text;
    else return reject(node, 'Expected top-level source function');
    const fn: Fn = {
      name,
      symbol: `${path.resolve(sf.fileName)}::${name}`,
      loc: location(node),
      language: 'typescript',
      params: [],
      body: [],
      clauses: [],
      effect: 'pure',
      returns: { kind: 'Unknown' },
    };
    this.functions.set(node, fn);
    this.active.add(node);
    this.program.functions.push(fn);
    try {
      if (
        !node.body ||
        node.asteriskToken ||
        node.typeParameters ||
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
      )
        reject(node, 'Unsupported production function signature');
      const scope: Scope = new Map();
      fn.params = this.parameters(node.parameters, scope);
      const signature = this.checker.getSignatureFromDeclaration(node)!;
      fn.returns = describeType(this.checker, signature.getReturnType(), node);
      if (fn.params.some((param) => !plainType(param.type)))
        reject(node, 'Unsupported production parameter type');
      if (!plainType(fn.returns)) reject(node, 'Unsupported production return type');
      fn.body = ts.isBlock(node.body)
        ? this.block(node.body.statements, scope)
        : [{ kind: 'return', expr: this.lower(node.body, scope), loc: location(node.body) }];
    } catch (err) {
      fn.body = [this.problem(err)];
      fn.effect = 'unknown';
    }
    this.active.delete(node);
    return fn;
  }
  private block(statements: readonly ts.Statement[], scope: Scope): Stmt[] {
    return statements.map((s) => {
      const loc = location(s);
      if (ts.isReturnStatement(s) && s.expression)
        return { kind: 'return', expr: this.lower(s.expression, scope), loc };
      if (ts.isVariableStatement(s)) {
        const b = this.binding(s, scope);
        const value = this.initializer(b.init, b.symbol, scope);
        scope.set(b.symbol, value.type!);
        return { kind: 'assign', target: b.name, expr: value, loc };
      }
      if (ts.isIfStatement(s)) {
        const branch = (stmt: ts.Statement) =>
          this.block(ts.isBlock(stmt) ? stmt.statements : [stmt], new Map(scope));
        const test = this.lower(s.expression, scope);
        if (test.type?.kind !== 'Bool') reject(s.expression, 'Expected boolean condition');
        return {
          kind: 'if',
          expr: test,
          body: branch(s.thenStatement),
          otherwise: s.elseStatement ? branch(s.elseStatement) : [],
          loc,
        };
      }
      if (ts.isThrowStatement(s) && ts.isNewExpression(s.expression)) {
        const ctor = s.expression.expression;
        const args = s.expression.arguments ?? [];
        if (
          ts.isIdentifier(ctor) &&
          ['Error', 'RangeError', 'TypeError'].includes(ctor.text) &&
          this.builtin(ctor, ctor.text) &&
          (args.length === 0 || (args.length === 1 && ts.isStringLiteralLike(args[0])))
        ) {
          return { kind: 'raise', reason: ctor.text, loc };
        }
        return reject(s, 'Expected a built-in exception with an inert message');
      }
      // A pure ignored call can occur in a mutant that forgets to check its result.
      if (ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)) {
        const value = this.lower(s.expression, scope);
        return { kind: 'expr', expr: value, loc };
      }
      return reject(s, 'Unsupported production statement or effect');
    });
  }
  private rowField(node: ts.Node | undefined, param: ts.ParameterDeclaration): string | undefined {
    if (
      node &&
      ts.isPropertyAccessExpression(node) &&
      !node.questionDotToken &&
      this.bound(node.expression, param.name)
    )
      return node.name.text;
  }
  private project(
    node: ts.CallExpression & { expression: ts.PropertyAccessExpression },
    scope: Scope,
    inSet: boolean,
  ): Expr {
    const base = this.lower(node.expression.expression, scope);
    const fn = callback(node.arguments[0], 1) ?? callback(node.arguments[0], 2);
    const body = fn && callbackResult(fn);
    if (!fn || !body || base.type?.kind !== 'Seq')
      return reject(node, 'Expected map over a dense sequence with a pure record projection');
    const field = this.rowField(body, fn.parameters[0]);
    const item = field && keyField(base.type.items[0], field);
    if (field && item) return expr(node, 'project', [base], { kind: 'Seq', items: [item] }, field);
    if (inSet && fn.parameters[1]) {
      const index = fn.parameters[1].name;
      if (this.bound(body, index)) return expr(node, 'indexed', [base], { kind: 'Seq', items: [int] });
      // Within one map the decimal position prefix (or suffix) uniquely identifies
      // the element. This abstraction is valid only beneath Set cardinality.
      if (ts.isTemplateExpression(body) && body.templateSpans.length === 2 && body.head.text === '') {
        const [first, last] = body.templateSpans;
        const prefix = this.bound(first.expression, index);
        const other = prefix ? last.expression : first.expression;
        const key = this.rowField(other, fn.parameters[0]);
        if (
          (prefix || this.bound(last.expression, index)) &&
          key &&
          keyField(base.type.items[0], key) &&
          /^[^0-9]+$/.test(first.literal.text) &&
          last.literal.text === ''
        ) {
          const ids = expr(
            other,
            'project',
            [base],
            { kind: 'Seq', items: [keyField(base.type.items[0], key)!] },
            key,
          );
          return expr(node, 'indexed', [ids], { kind: 'Seq', items: [int] });
        }
      }
    }
    return reject(node, 'Unsupported map callback');
  }
  private noDuplicates(
    node: ts.CallExpression & { expression: ts.PropertyAccessExpression },
    scope: Scope,
  ): Expr {
    const rows = node.expression.expression;
    const fn = callback(node.arguments[0], 2);
    const inner = fn && this.method(callbackResult(fn), 'every', 1);
    const slice = inner && this.method(inner.expression.expression, 'slice', 1);
    const start = slice?.arguments[0];
    const other = inner && callback(inner.arguments[0], 1);
    const compare = other && callbackResult(other);
    if (
      !fn ||
      !other ||
      !slice ||
      !ts.isIdentifier(rows) ||
      !this.bound(slice.expression.expression, rows) ||
      !start ||
      !ts.isBinaryExpression(start) ||
      start.operatorToken.kind !== ts.SyntaxKind.PlusToken ||
      !this.bound(start.left, fn.parameters[1].name) ||
      !ts.isNumericLiteral(start.right) ||
      Number(start.right.text) !== 1 ||
      !compare ||
      !ts.isBinaryExpression(compare) ||
      compare.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken
    )
      return reject(node, 'Unsupported pairwise comparison');
    const field = this.rowField(compare.left, fn.parameters[0]);
    const base = this.lower(rows, scope);
    const item = field && base.type?.kind === 'Seq' && keyField(base.type.items[0], field);
    if (!field || !item || this.rowField(compare.right, other.parameters[0]) !== field)
      return reject(node, 'Pairwise comparison must check the same scalar field on both records');
    return expr(
      node,
      'nodup',
      [expr(compare, 'project', [base], { kind: 'Seq', items: [item] }, field)],
      bool,
    );
  }
  private table(node: ts.Node, values: ts.Expression, scope: Scope): Expr {
    const method = this.method(values, 'values', 0);
    const map = method?.expression.expression;
    if (map) {
      const local = this.observed(map, 'values', scope);
      if (local) return local;
    }
    if (!map || !ts.isNewExpression(map) || !this.builtin(map.expression, 'Map'))
      return reject(node, 'Expected values of a freshly constructed Map');
    return this.tableContents(node, map, scope);
  }
  private tableContents(node: ts.Node, map: ts.NewExpression, scope: Scope): Expr {
    if (map.arguments?.length !== 1) return reject(node, 'Expected one argument to Map');
    const pairs = this.method(map.arguments[0], 'map', 1);
    const fn = pairs && (callback(pairs.arguments[0], 1) ?? callback(pairs.arguments[0], 2));
    let pair = fn && callbackResult(fn);
    if (pair && ts.isAsExpression(pair) && pair.type.getText() === 'const') pair = pair.expression;
    if (
      !pairs ||
      !fn ||
      !pair ||
      !ts.isArrayLiteralExpression(pair) ||
      pair.elements.length !== 2 ||
      !this.bound(pair.elements[1], fn.parameters[0].name)
    )
      return reject(node, 'Expected [key, row] pairs');
    const base = this.lower(pairs.expression.expression, scope);
    const key = this.rowField(pair.elements[0], fn.parameters[0]);
    const positional = fn.parameters[1] && this.bound(pair.elements[0], fn.parameters[1].name);
    if (base.type?.kind !== 'Seq' || (!positional && (!key || !keyField(base.type.items[0], key))))
      return reject(node, 'Unsupported Map key');
    return expr(node, 'tableValues', [base], base.type, positional ? undefined : key);
  }
  private cardinality(node: ts.Node, constructor: ts.NewExpression, scope: Scope): Expr {
    if (constructor.arguments?.length !== 1) return reject(node, 'Expected one argument to Set');
    const arg = constructor.arguments[0];
    const map = this.method(arg, 'map', 1);
    const base = map ? this.project(map, scope, true) : this.lower(arg, scope);
    if (base.type?.kind !== 'Seq' || !scalar(base.type.items[0]) || base.type.items[0].kind === 'Float64')
      return reject(node, 'Expected a sequence of equality-comparable keys');
    return expr(
      node,
      'cardinality',
      [expr(constructor, 'toSet', [base], { kind: 'Set', items: base.type.items })],
      int,
    );
  }
  private lower(node: ts.Expression, scope: Scope): Expr {
    if (ts.isParenthesizedExpression(node)) return this.lower(node.expression, scope);
    if (ts.isIdentifier(node)) {
      const symbol = this.symbol(node)!;
      if (this.observedCollections.has(symbol))
        reject(node, 'The local collection may only be read through its supported observation');
      const type = scope.get(symbol);
      if (type) return expr(node, 'var', [], type, node.text);
      return reject(node, 'Unbound or mutable value ' + node.text);
    }
    if (ts.isStringLiteralLike(node)) return expr(node, 'str', [], { kind: 'String' }, node.text);
    if (ts.isBigIntLiteral(node))
      return expr(node, 'int', [], int, BigInt(node.text.slice(0, -1)).toString());
    if (ts.isNumericLiteral(node))
      return expr(node, 'float', [], { kind: 'Float64' }, String(Number(node.text)));
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword)
      return expr(node, 'bool', [], bool, node.kind === ts.SyntaxKind.TrueKeyword);
    if (ts.isPrefixUnaryExpression(node)) {
      const value = this.lower(node.operand, scope);
      if (node.operator === ts.SyntaxKind.ExclamationToken && value.type?.kind === 'Bool')
        return expr(node, 'not', [value], bool);
      if (node.operator === ts.SyntaxKind.MinusToken && ['Int', 'Float64'].includes(value.type!.kind))
        return expr(node, 'neg', [value], value.type!);
    }
    if (ts.isArrayLiteralExpression(node)) {
      if (node.elements.length === 1 && ts.isSpreadElement(node.elements[0]))
        return this.table(node, node.elements[0].expression, scope);
      const type = this.checker.getContextualType(node) ?? this.checker.getTypeAtLocation(node);
      return expr(
        node,
        'sequence',
        node.elements.map((el) => this.lower(el, scope)),
        describeType(this.checker, type, node),
      );
    }
    if (ts.isBinaryExpression(node)) {
      const op = operators.get(node.operatorToken.getText());
      if (!op) return reject(node, 'Unsupported operator or mutation');
      const left = this.lower(node.left, scope),
        right = this.lower(node.right, scope);
      if (!scalar(left.type) || !scalar(right.type)) return reject(node, 'Non-scalar binary operation');
      if (['and', 'or'].includes(op) && (left.type!.kind !== 'Bool' || right.type!.kind !== 'Bool'))
        return reject(node, 'Logical operators require booleans');
      return expr(node, op, [left, right], this.type(node));
    }
    if (ts.isConditionalExpression(node)) {
      const test = this.lower(node.condition, scope);
      if (test.type?.kind !== 'Bool') return reject(node.condition, 'Expected boolean condition');
      return expr(
        node,
        'ite',
        [test, this.lower(node.whenTrue, scope), this.lower(node.whenFalse, scope)],
        this.type(node),
      );
    }
    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
      if (this.builtin(node.name, 'size')) {
        const local = this.observed(node.expression, 'size', scope);
        if (local) return local;
        if (ts.isNewExpression(node.expression) && this.builtin(node.expression.expression, 'Set'))
          return this.cardinality(node, node.expression, scope);
      }
      const base = this.lower(node.expression, scope);
      if (base.type?.kind === 'Seq' && this.builtin(node.name, 'length'))
        return expr(node, 'length', [base], int);
      if (base.type?.kind === 'Record' && Object.hasOwn(base.type.fields, node.name.text))
        return expr(node, 'field', [base], base.type.fields[node.name.text], node.name.text);
    }
    if (ts.isCallExpression(node) && !node.questionDotToken && !node.arguments.some(ts.isSpreadElement)) {
      const map = this.method(node, 'map', 1);
      if (map) return this.project(map, scope, false);
      const every = this.method(node, 'every', 1);
      if (every) return this.noDuplicates(every, scope);
      const from = this.method(node, 'from', 1);
      if (from && this.builtin(from.expression.expression, 'Array'))
        return this.table(node, node.arguments[0], scope);
      let callee: ts.Node = node.expression;
      if (!ts.isIdentifier(callee)) {
        if (
          !ts.isPropertyAccessExpression(callee) ||
          callee.questionDotToken ||
          !ts.isIdentifier(callee.expression) ||
          !this.symbol(callee.expression)?.declarations?.some(ts.isNamespaceImport)
        )
          return reject(node, 'Unsupported method call');
        callee = callee.name;
      }
      let symbol = this.symbol(callee);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = this.checker.getAliasedSymbol(symbol);
      const decl = symbol?.valueDeclaration;
      const def = decl && ts.isVariableDeclaration(decl) ? decl.initializer : decl;
      if (
        !def ||
        !this.sources.has(def.getSourceFile()) ||
        !(ts.isFunctionDeclaration(def) || ts.isArrowFunction(def) || ts.isFunctionExpression(def))
      )
        return reject(node, 'Unresolved production call');
      const fn = this.fn(def);
      if (node.arguments.length !== def.parameters.length)
        return reject(node, `Unsupported argument list for ${fn.name}`);
      // Preserve the resolved call, even when the callee body or an argument is
      // opaque. Other backends can examine its real source and bind that site.
      const args = node.arguments.map((arg) => {
        try {
          return this.lower(arg, scope);
        } catch (err) {
          const issue = this.problem(err);
          return {
            op: 'unsupported',
            args: [],
            value: issue.reason,
            loc: issue.loc,
            type: { kind: 'Unknown' } as Type,
          };
        }
      });
      return expr(node, 'call', args, fn.returns, fn.symbol);
    }
    return reject(node, `Unsupported symbolic expression ${ts.SyntaxKind[node.kind]}`);
  }
}

/** Resolve the real import graph without evaluating project code. The native runtime
 * is pinned to this installation, matching the host replay loader. */
export function collectTypescript(file: string): PropertyProgram {
  const entry = path.resolve(file);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    types: [],
    allowImportingTsExtensions: true,
  };
  const host = ts.createCompilerHost(options, true);
  const runtime = ['../runtime/index.ts', '../../src/runtime/index.ts', '../runtime/index.d.ts']
    .map((f) => fileURLToPath(new URL(f, import.meta.url)))
    .find(existsSync);
  host.resolveModuleNames = (names, importer) =>
    names.map((name) =>
      name === 'veryveri' && runtime
        ? {
            resolvedFileName: runtime,
            extension: runtime.endsWith('.d.ts') ? ts.Extension.Dts : ts.Extension.Ts,
          }
        : ts.resolveModuleName(name, importer, options, host).resolvedModule,
    );
  const compiler = ts.createProgram([entry], options, host);
  const source = compiler.getSourceFile(entry);
  if (!source) throw new Error(`Cannot read TypeScript property module ${entry}`);
  return new Collector(compiler, entry).run(source);
}
