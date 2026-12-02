import { moduleBindings } from './module-bindings.js';
import path from 'node:path';
import ts from 'typescript';
import { compilerPredicateKinds, standardLibraryCall } from './native.js';
import { regexCall } from './regex.js';
import type { Expr, Fn, Loc, SourceIR, Stmt, Type } from '../ir.js';
import { commentLines, contract } from './contracts.js';
import { describeType } from './ts-types.js';

type Definition = ts.FunctionDeclaration | ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression;
interface Binding {
  declaration: Definition;
  owner: ts.Node;
  name: string;
  symbol: string;
}
type Locate = (node: ts.Node) => Loc;
const operators: Partial<Record<ts.SyntaxKind, string>> = {
  [ts.SyntaxKind.AsteriskToken]: '*',
  [ts.SyntaxKind.SlashToken]: '/',
  [ts.SyntaxKind.PercentToken]: '%',
  [ts.SyntaxKind.AmpersandAmpersandToken]: 'and',
  [ts.SyntaxKind.BarBarToken]: 'or',
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: '==',
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: '!=',
  [ts.SyntaxKind.LessThanToken]: '<',
  [ts.SyntaxKind.LessThanEqualsToken]: '<=',
  [ts.SyntaxKind.GreaterThanToken]: '>',
  [ts.SyntaxKind.GreaterThanEqualsToken]: '>=',
};

/** @contract
 * ensure result.op === op
 * ensure result.args.length === 2
 * ensure result.args[0] === left && result.args[1] === right
 * ensure result.args[0].op === left.op && result.args[1].op === right.op
 * ensure result.loc === loc
 */
function binaryNode(op: string, left: Expr, right: Expr, loc: Loc): Expr {
  return { op, args: [left, right], loc };
}

/** @contract
 * ensure (result === '+') === (token.kind === ts.SyntaxKind.PlusToken)
 * ensure (result === '-') === (token.kind === ts.SyntaxKind.MinusToken)
 * ensure token.kind === ts.SyntaxKind.PlusToken || token.kind === ts.SyntaxKind.MinusToken || result === ''
 */
function additiveOperator(token: ts.Node): string {
  if (token.kind === ts.SyntaxKind.PlusToken) return '+';
  if (token.kind === ts.SyntaxKind.MinusToken) return '-';
  return '';
}

/** @contract
 * ensure result.length === 3
 * ensure result[0] === node.condition
 * ensure result[1] === node.whenTrue
 * ensure result[2] === node.whenFalse
 */
function conditionalChildren(node: ts.ConditionalExpression): [ts.Expression, ts.Expression, ts.Expression] {
  return [node.condition, node.whenTrue, node.whenFalse];
}

function staticPath(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (node.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
    const base = staticPath(node.expression);
    if (base) return `${base}.${node.name.text}`;
  }
  return undefined;
}

function createSnapshotProgram(files: Map<string, string>): ts.Program {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    skipLibCheck: true,
    types: [],
    noEmit: true,
  };
  const host = ts.createCompilerHost(options, true);
  const byPath = new Map([...files].map(([file, source]) => [path.resolve(file), source]));
  const dirs = new Set<string>();
  for (const file of byPath.keys()) {
    for (let dir = path.dirname(file); !dirs.has(dir); dir = path.dirname(dir)) dirs.add(dir);
  }
  const libDir = path.dirname(ts.getDefaultLibFilePath(options));
  const inLib = (f: string) =>
    path.dirname(path.resolve(f)) === libDir && /^lib\..*\.d\.ts$/.test(path.basename(f));
  const diskRead = host.readFile.bind(host);
  const diskHas = host.fileExists.bind(host);
  const diskDir = host.directoryExists?.bind(host);
  host.fileExists = (file) => byPath.has(path.resolve(file)) || (inLib(file) && diskHas(file));
  host.readFile = (file) => byPath.get(path.resolve(file)) ?? (inLib(file) ? diskRead(file) : undefined);
  host.directoryExists = (dir) => dirs.has(path.resolve(dir)) || !!diskDir?.(dir);
  host.realpath = (file) => path.resolve(file);
  host.getSourceFile = (file, language) => {
    const text = host.readFile(file);
    return text === undefined ? undefined : ts.createSourceFile(file, text, language, true);
  };
  return ts.createProgram({ rootNames: [...byPath.keys()], options, host });
}

function bindings(sf: ts.SourceFile, file: string): Binding[] {
  const found: Binding[] = [];
  function add(declaration: Definition, name: string, owner: ts.Node) {
    if (declaration.body) found.push({ declaration, name, owner, symbol: `${file}::${name}` });
  }
  for (const node of sf.statements) {
    if (ts.isFunctionDeclaration(node) && node.name) add(node, node.name.text, node);
    if (ts.isVariableStatement(node) && node.declarationList.flags & ts.NodeFlags.Const) {
      for (const decl of node.declarationList.declarations)
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        )
          add(decl.initializer, decl.name.text, node);
    }
    if (ts.isClassDeclaration(node) && node.name) {
      for (const member of node.members)
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          add(member, `${node.name.text}.${member.name.text}`, member);
        }
    }
  }
  return found;
}

class Lowering {
  readonly fn: Fn;
  private readonly sf: ts.SourceFile;
  private readonly parameterTypes = new Map<string, Type>();
  private readonly checker: ts.TypeChecker;
  private readonly locals = new Set<string>();
  private readonly hoistedCallables = new Map<string, Fn>();
  private readonly shadowed = new Set<string>();
  private readonly effects = new Set<string>();
  readonly callees = new Set<string>();

  constructor(
    private binding: Binding,
    private result: SourceIR,
    private program: ts.Program,
    private resolved: ReadonlyMap<ts.Node, string>,
  ) {
    this.checker = program.getTypeChecker();
    const declaration = binding.declaration;
    this.sf = declaration.getSourceFile();
    const signature = this.checker.getSignatureFromDeclaration(declaration)!;
    const params = declaration.parameters.map((param) => ({
      name: param.name.getText(),
      type: this.nodeParameter(param) ?? this.typeAt(param),
    }));
    const async = declaration.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
    const returnType = signature.getReturnType();
    const returns = describeType(
      this.checker,
      async ? (this.checker.getAwaitedType(returnType) ?? returnType) : returnType,
      declaration,
    );
    this.fn = {
      name: binding.name,
      symbol: binding.symbol,
      language: 'typescript',
      async,
      loc: this.nodeLoc(binding.owner),
      params,
      returns,
      body: [],
      clauses: [],
      effect: 'pure',
    };
    if (
      ts.isMethodDeclaration(declaration) &&
      !declaration.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) &&
      ts.isClassDeclaration(declaration.parent) &&
      !declaration.parent.heritageClauses?.length
    ) {
      const fields: Record<string, Type> = Object.create(null);
      for (const member of declaration.parent.members)
        if (
          ts.isPropertyDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          !member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)
        )
          fields[member.name.text] = this.typeAt(member);
      for (const member of declaration.parent.members) {
        if (!ts.isConstructorDeclaration(member)) continue;
        for (const p of member.parameters) {
          if (ts.isIdentifier(p.name) && ts.isParameterPropertyDeclaration(p, member)) fields[p.name.text] = this.typeAt(p);
        }
      }
      this.fn.receiver = 'this';
      params.unshift({ name: 'this', type: { kind: 'Record', mutable: true, fields } });
      this.fn.assumptions = ['Receiver has the declared class implementation and plain declared data fields'];
    }
    for (const param of params) {
      this.locals.add(param.name);
      this.parameterTypes.set(param.name, param.type);
    }
    this.parameterTypes.set('result', returns);
  }

  private range = (start: number, end: number): Loc => {
    const from = this.sf.getLineAndCharacterOfPosition(start);
    const to = this.sf.getLineAndCharacterOfPosition(end);
    return {
      file: this.result.file,
      line: from.line + 1,
      column: from.character + 1,
      endLine: to.line + 1,
      endColumn: to.character + 1,
    };
  };
  private nodeLoc = (node: ts.Node): Loc => this.range(node.getStart(this.sf), node.end);
  private typeCache = new Map<ts.Type, Type>();
  private compilerNamespace(node: ts.Node, predicate = false): boolean {
    if (!ts.isIdentifier(node)) return false;
    const symbol = predicate
      ? this.checker.resolveName(node.text, this.binding.declaration.body, ts.SymbolFlags.Value, false)
      : this.checker.getSymbolAtLocation(node);
    const declaration = symbol?.declarations?.[0];
    const clause =
      declaration &&
      (ts.isImportClause(declaration)
        ? declaration
        : ts.isNamespaceImport(declaration)
          ? declaration.parent
          : undefined);
    return (
      !!clause &&
      ts.isStringLiteral(clause.parent.moduleSpecifier) &&
      clause.parent.moduleSpecifier.text === 'typescript'
    );
  }

  private nodeParameter(param: ts.ParameterDeclaration): Type | undefined {
    const annotation = param.type;
    if (
      !annotation ||
      !ts.isTypeReferenceNode(annotation) ||
      !ts.isQualifiedName(annotation.typeName) ||
      !this.compilerNamespace(annotation.typeName.left)
    )
      return;
    const name = annotation.typeName.right.text;
    if (['Node', 'Expression', 'Statement'].includes(name)) return { kind: 'TypeScriptNode', kinds: [] };
    if (name === 'Identifier' || name === 'StringLiteral' || name === 'ConditionalExpression')
      return { kind: 'TypeScriptNode', kinds: [ts.SyntaxKind[name]] };
  }

  private typeAt(node: ts.Node): Type {
    const type = this.checker.getTypeAtLocation(node);
    const cached = this.typeCache.get(type);
    if (cached) return cached;
    const description = describeType(this.checker, type, node);
    this.typeCache.set(type, description);
    return description;
  }

  private parsedExpr = (text: string, offset: number, renamed?: string): Expr => {
    const parsed = ts.createSourceFile('predicate.ts', `(${text})`, ts.ScriptTarget.Latest, true);
    const statement = parsed.statements[0];
    const loc = this.range(offset, offset + text.length);
    const diagnostics = (parsed as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics;
    if (
      diagnostics?.length ||
      parsed.statements.length !== 1 ||
      !statement ||
      !ts.isExpressionStatement(statement) ||
      !ts.isParenthesizedExpression(statement.expression)
    ) {
      this.result.diagnostics.push({ message: 'Invalid TypeScript predicate', loc });
      return { op: 'unsupported', args: [], value: 'Invalid TypeScript predicate', loc };
    }
    const locate = (node: ts.Node) => this.range(offset + node.getStart(parsed) - 1, offset + node.end - 1);
    return this.expr(statement.expression.expression, locate, true, renamed);
  };

  private expr(
    node: ts.Expression,
    locate: Locate = this.nodeLoc,
    predicate = false,
    renamed?: string,
  ): Expr {
    const loc = locate(node);
    const make = (op: string, args: Expr[] = [], value?: string | boolean): Expr => {
      const expression: Expr = { op, args, loc };
      if (value !== undefined) expression.value = value;
      expression.type = predicate ? this.contractType(expression) : this.typeAt(node);
      return expression;
    };
    const lower = (child: ts.Expression) => this.expr(child, locate, predicate, renamed);
    const unsupported = (reason: string) => {
      if (!predicate) this.effects.add('unknown');
      this.result.diagnostics.push({ message: reason, loc });
      return make('unsupported', [], reason);
    };
    if (!predicate && ts.isArrowFunction(node) && !node.modifiers?.length &&
        node.parameters.every(p => ts.isIdentifier(p.name) && !p.initializer && !p.dotDotDotToken)) {
      const body = ts.isBlock(node.body)
        ? node.body.statements.length === 1 && ts.isReturnStatement(node.body.statements[0])
          ? node.body.statements[0].expression : undefined
        : node.body;
      if (body) {
        const names = node.parameters.map(p => (p.name as ts.Identifier).text);
        const introduced = names.filter(name => !this.locals.has(name));
        for (const name of introduced) this.locals.add(name);
        const result: Expr = { op: 'closure', loc, argNames: names, args: [lower(body)] };
        for (const name of introduced) this.locals.delete(name);
        return result;
      }
    }
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node))
      return lower(node.expression);
    if (ts.isAwaitExpression(node)) {
      const operand = lower(node.expression);
      if (operand.op === 'call') return { ...operand, awaited: true };
      return unsupported('Await requires a modeled promise or a directly resolved async call');
    }
    if (ts.isTypeOfExpression(node)) return make('typeof', [lower(node.expression)]);
    if (ts.isTemplateExpression(node)) {
      const parts: Expr[] = [{ op: 'str', value: node.head.text, args: [], loc: locate(node.head) }];
      for (const span of node.templateSpans)
        parts.push(lower(span.expression), {
          op: 'str',
          value: span.literal.text,
          args: [],
          loc: locate(span.literal),
        });
      return make('template', parts);
    }
    if (ts.isArrayLiteralExpression(node)) {
      return make(
        'sequence',
        node.elements.map((el) =>
          ts.isOmittedExpression(el) ? { op: 'hole', args: [], loc: locate(el) } : ts.isSpreadElement(el) ? { op: 'spread', args: [lower(el.expression)], loc: locate(el) } : lower(el),
        ),
      );
    }
    if (ts.isElementAccessExpression(node) && node.questionDotToken && ts.isNumericLiteral(node.argumentExpression))
      return make('optionalIndex', [lower(node.expression), lower(node.argumentExpression)]);
    if (ts.isElementAccessExpression(node) && !node.questionDotToken)
      return make('index', [lower(node.expression), lower(node.argumentExpression)]);
    if (ts.isParenthesizedExpression(node)) return lower(node.expression);
    if (ts.isIdentifier(node)) {
      if (!predicate && this.fn.nested?.length) {
        const binding = ts.isShorthandPropertyAssignment(node.parent)
          ? this.checker.getShorthandAssignmentValueSymbol(node.parent) : this.checker.getSymbolAtLocation(node);
        const declaration = binding?.valueDeclaration;
        const nested = declaration && this.fn.nested.find(fn => fn.symbol === this.resolved.get(declaration));
        if (nested) {
          this.hoistedCallables.set(node.text, nested);
          return make('var', [], node.text);
        }
      }
      if (
        node.text === 'undefined' &&
        !this.locals.has(node.text) &&
        (predicate || !this.checker.getSymbolAtLocation(node)?.valueDeclaration)
      )
        return make('undefined');
      if (this.shadowed.has(node.text) && !predicate) return unsupported(`Shadowed variable ${node.text}`);
      if (!this.locals.has(node.text) && Object.hasOwn(this.result.moduleBindings ?? {}, node.text)) {
        const symbol = predicate ? this.checker.resolveName(node.text, this.binding.declaration.body, ts.SymbolFlags.Value, false) : this.checker.getSymbolAtLocation(node);
        const decl = symbol?.valueDeclaration;
        if (decl && ts.isVariableDeclaration(decl) && ts.isVariableStatement(decl.parent.parent) && decl.parent.parent.parent === this.sf) {
          if (!predicate) this.effects.add('global_state');
          return make('moduleRef', [], node.text);
        }
      }
      if (!predicate && !this.locals.has(node.text)) this.effects.add('global_state');
      return make('var', [], node.text === renamed ? 'result' : node.text);
    }
    if (node.kind === ts.SyntaxKind.ThisKeyword) return make('var', [], 'this');
    if (ts.isBigIntLiteral(node))
      return make('int', [], BigInt(node.text.replace(/_/g, '').slice(0, -1)).toString());
    if (ts.isNumericLiteral(node)) return make('float', [], String(Number(node.text.replace(/_/g, ''))));
    if (ts.isStringLiteralLike(node)) return make('str', [], node.text);
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword)
      return make('bool', [], node.kind === ts.SyntaxKind.TrueKeyword);
    if (node.kind === ts.SyntaxKind.NullKeyword) return make('null');
    if (
      !predicate &&
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ['Map', 'Set'].includes(node.expression.text) &&
      (node.arguments?.length ?? 0) <= 1
    ) {
      const declaration = this.checker.getSymbolAtLocation(node.expression)?.valueDeclaration;
      if (declaration && this.program.isSourceFileDefaultLibrary(declaration.getSourceFile())) {
        this.fn.assumptions = [
          ...new Set([
            ...(this.fn.assumptions ?? []),
            `The global ${node.expression.text} constructor is the standard ECMAScript built-in`,
          ]),
        ];
        if (node.arguments?.length) return make('fromIterable', [lower(node.arguments[0])]);
        return make(node.expression.text === 'Map' ? 'emptyMap' : 'emptySet');
      }
    }
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
        return make('coalesce', [lower(node.left), lower(node.right)]);
      let op = node.operatorToken.kind === ts.SyntaxKind.InKeyword
        ? 'hasProperty' : additiveOperator(node.operatorToken) || operators[node.operatorToken.kind];
      if (!op) return unsupported(`Unsupported binary operator ${node.operatorToken.getText()}`);
      const left = lower(node.left),
        right = lower(node.right);
      if (op === '==' || op === '!=') {
        const test = left.op === 'typeof' && right.op === 'str' && right.value === 'function' ? left :
          right.op === 'typeof' && left.op === 'str' && left.value === 'function' ? right : undefined;
        if (test) {
          const callable = make('isCallable', test.args);
          return op === '==' ? callable : make('not', [callable]);
        }
      }
      if (op === '/' || op === '%') {
        const type = predicate ? this.contractType(left) : this.typeAt(node);
        if (type?.kind === 'Int') op = op === '/' ? 'truncdiv' : 'truncmod';
        else if (type?.kind === 'Float64' && op === '/') op = 'jsdiv';
        else if (type?.kind !== 'Float64') return unsupported('Unknown numeric division semantics');
      }
      const result = binaryNode(op, left, right, loc);
      result.type = predicate ? this.contractType(result) : this.typeAt(node);
      return result;
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const op =
        node.operator === ts.SyntaxKind.ExclamationToken
          ? 'not'
          : node.operator === ts.SyntaxKind.MinusToken
            ? 'neg'
            : undefined;
      return op ? make(op, [lower(node.operand)]) : unsupported('Unsupported prefix operator');
    }
    if (ts.isConditionalExpression(node))
      return make('ite', conditionalChildren(node).map(lower));
    if (ts.isPropertyAccessExpression(node)) {
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        this.compilerNamespace(node.expression.expression, predicate)
      ) {
        const name = node.expression.name.text;
        if (name === 'SyntaxKind' || name === 'ScriptTarget')
          return make('compilerEnum', [], name + '.' + node.name.text);
      }
      if (
        !predicate &&
        this.checker.getSymbolAtLocation(node.name)?.flags! &
          (ts.SymbolFlags.GetAccessor | ts.SymbolFlags.SetAccessor)
      )
        return unsupported('Accessor has unmodeled effects');
      return make(
        node.questionDotToken ? 'optionalField' : 'field',
        [lower(node.expression)],
        node.name.text,
      );
    }
    if (ts.isObjectLiteralExpression(node)) {
      const fields: Expr[] = [];
      let spread: Expr | undefined;
      for (const member of node.properties) {
        if (ts.isSpreadAssignment(member) && member === node.properties[0]) {
          spread = lower(member.expression);
          continue;
        }
        if (ts.isSpreadAssignment(member)) {
          fields.push({op:'recordSpread', args:[lower(member.expression)], loc:locate(member)});
          continue;
        }
        if (
          !(ts.isPropertyAssignment(member) || ts.isShorthandPropertyAssignment(member)) ||
          !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) ||
          member.name.text === '__proto__'
        )
          return unsupported('Unsupported object literal member or spread order');
        const value = ts.isPropertyAssignment(member) ? member.initializer : member.name;
        fields.push({ op: 'fieldInit', args: [lower(value)], value: member.name.text, loc: locate(member) });
      }
      // Object literals and spreads allocate a fresh writable object, even with a readonly source.
      return spread ? make('update', [spread, ...fields], true) : make('record', fields, true);
    }
    if (ts.isCallExpression(node) && !node.questionDotToken) {
      const spelling = staticPath(node.expression);
      if (!predicate) {
        const native = standardLibraryCall(node,this.checker);
        if (native) return make(native.op,[lower(native.arg)]);
      }
      if (ts.isIdentifier(node.expression) && spelling === 'String' && node.arguments.length <= 1) {
        const binding = predicate
          ? this.checker.resolveName('String', this.binding.declaration.body, ts.SymbolFlags.Value, false)
          : this.checker.getSymbolAtLocation(node.expression);
        if (binding?.valueDeclaration && this.program.isSourceFileDefaultLibrary(binding.valueDeclaration.getSourceFile()))
          return make('toString', node.arguments.map(lower));
      }
      if ((spelling === 'BigInt' || spelling === 'Number' || spelling === 'Boolean') && ts.isIdentifier(node.expression) &&
          node.arguments.length <= 1 && (!node.arguments.length || !ts.isSpreadElement(node.arguments[0]))) {
        const symbol = predicate
          ? this.checker.resolveName(spelling, this.binding.declaration.body, ts.SymbolFlags.Value, false)
          : this.checker.getSymbolAtLocation(node.expression);
        const decl = symbol?.valueDeclaration;
        if (decl && this.program.isSourceFileDefaultLibrary(decl.getSourceFile())) {
          if (spelling === 'Boolean')
            return node.arguments.length ? make('truth', [lower(node.arguments[0])]) : make('bool', [], false);
          if (spelling === 'Number' && !node.arguments.length) return make('float', [], '0');
          return make(spelling === 'BigInt' ? 'toInteger' : 'toFloat', node.arguments.length ? node.arguments.map(lower) : [make('undefined')]);
        }
      }
      if (!predicate && ts.isIdentifier(node.expression)) {
        const binding = this.checker
          .getSymbolAtLocation(node.expression)
          ?.declarations?.find(ts.isImportSpecifier);
        if (binding) {
          const module = binding.parent.parent.parent.moduleSpecifier;
          const name = (binding.propertyName ?? binding.name).text;
          if (ts.isStringLiteral(module) && module.text === 'node:child_process' && name === 'spawnSync') {
            this.effects.add('foreign');
            this.fn.assumptions = [
              ...new Set([
                ...(this.fn.assumptions ?? []),
                'Node spawnSync outcome is supplied by the environment: exit, signal, system error (including timeout), or synchronous throw',
              ]),
            ];
            return make('call', node.arguments.map(lower), '@process.spawnSync');
          }
          if (
            ts.isAwaitExpression(node.parent) &&
            ts.isStringLiteral(module) &&
            module.text === 'node:fs/promises' &&
            ['readFile', 'writeFile', 'mkdtemp', 'rm'].includes(name)
          ) {
            this.effects.add('foreign');
            this.fn.assumptions = [
              ...new Set([
                ...(this.fn.assumptions ?? []),
                'Node fs/promises ' +
                  name +
                  ': settlement may succeed or reject; filesystem contents and completion time are unconstrained',
              ]),
            ];
            return make('call', node.arguments.map(lower), '@fs.' + name);
          }
        }
      }
      const method = ts.isPropertyAccessExpression(node.expression) ? node.expression : undefined;
      if (method && !method.questionDotToken) {
        if (!predicate && method.name.text === 'from' && ts.isIdentifier(method.expression) &&
            node.arguments.length >= 1 && node.arguments.length <= 2) {
          const binding = this.checker.getSymbolAtLocation(method.expression)?.declarations?.find(ts.isImportSpecifier);
          if (binding && (binding.propertyName ?? binding.name).text === 'Buffer') {
            const module = binding.parent.parent.parent.moduleSpecifier;
            if (ts.isStringLiteral(module) && module.text === 'node:buffer')
              return make('encodeText', node.arguments.map(lower));
          }
        }
        const objectBuiltins: Record<string,string> = {
          'Object.keys':'objectKeys', 'Object.entries':'objectEntries', 'Object.values':'objectValues',
          'Object.hasOwn':'hasOwn', 'Object.create':'createObject', 'Object.fromEntries':'objectFromEntries',
          'Array.from':'arrayFrom', 'JSON.stringify':'jsonStringify',
        };
        if (!predicate && spelling && Object.hasOwn(objectBuiltins,spelling) && ts.isIdentifier(method.expression) &&
            this.checker.getSymbolAtLocation(method.expression)?.valueDeclaration?.getSourceFile().hasNoDefaultLib &&
            node.arguments.length === (spelling === 'Object.hasOwn' ? 2 : 1))
          return make(objectBuiltins[spelling], node.arguments.map(lower));
        if (this.compilerNamespace(method.expression, predicate) && node.arguments.length === 1) {
          const kinds = compilerPredicateKinds(method.name.text);
          if (kinds !== undefined) return {...make('nodeIs',[lower(node.arguments[0])]),nodeTest:{language:'typescript',kinds}};
        }
        const native =
          predicate ||
          this.checker
            .getSymbolAtLocation(method.name)
            ?.declarations?.some((d) => this.program.isSourceFileDefaultLibrary(d.getSourceFile()));
        if (!predicate) {
          const modeled = regexCall(node, native === true, id => {
            const declaration = this.checker.getSymbolAtLocation(id)?.valueDeclaration;
            return !!declaration && this.program.isSourceFileDefaultLibrary(declaration.getSourceFile());
          });
          if (modeled) return {...make('regex',modeled.args.map(lower)),regex:modeled.spec};
          if (native && !node.arguments.length && ['keys','values','entries'].includes(method.name.text)) {
            const parent = node.parent;
            const consumed = ts.isSpreadElement(parent) || (ts.isForOfStatement(parent) && parent.expression === node) ||
              (ts.isCallExpression(parent) && staticPath(parent.expression) === 'Array.from' && parent.arguments[0] === node);
            if (consumed) return make('iteratorView', [lower(method.expression)], method.name.text);
          }
          if (
            native &&
            method.name.text === 'push' &&
            this.checker.isArrayType(this.checker.getTypeAtLocation(method.expression))
          ) {
            const additions = node.arguments.map((arg) =>
              ts.isSpreadElement(arg) ? make('spread', [lower(arg.expression)]) : lower(arg),
            );
            this.effects.add('input_mutation');
            return make('appendItems', [lower(method.expression), make('sequence', additions)]);
          }
          if (native && method.name.text === 'pop' && !node.arguments.length &&
              this.checker.isArrayType(this.checker.getTypeAtLocation(method.expression))) {
            this.effects.add('input_mutation');
            return make('popSequence', [lower(method.expression)]);
          }
          if (native && method.name.text === 'reverse' && !node.arguments.length && ts.isArrayLiteralExpression(method.expression))
            return make('reverseCopy', [lower(method.expression)]);
          if (native && method.name.text === 'slice' && this.checker.isArrayType(this.checker.getTypeAtLocation(method.expression)) &&
              node.arguments.length <= 2)
            return make('sequenceSlice', [lower(method.expression), ...node.arguments.map(lower)]);
        }
        if (
          native &&
          [
            'entries',
            'keys',
            'values',
            'flatMap',
            'find',
            'findIndex',
            'forEach',
            'sort',
            'startsWith',
            'endsWith',
            'split',
            'trim',
            'join',
            'reduce',
            'includes',
            'has',
            'get',
            'set',
            'add',
            'delete',
            'some',
            'every',
            'map',
            'filter',
          ].includes(method.name.text)
        ) {
          const args = node.arguments.map((arg) => {
            if (!predicate && ['map', 'flatMap', 'filter', 'some', 'every', 'find', 'findIndex', 'forEach'].includes(method.name.text) && ts.isIdentifier(arg)) {
              const declaration = this.checker.getSymbolAtLocation(arg)?.valueDeclaration;
              const target =
                declaration &&
                this.resolved.get(
                  ts.isVariableDeclaration(declaration) && declaration.initializer
                    ? declaration.initializer
                    : declaration,
                );
              if (target) {
                this.callees.add(target);
                return { op: 'callback', args: [], value: target, loc: locate(arg) };
              }
            }
            if (
              !predicate &&
              staticPath(arg) === 'Number.isSafeInteger' &&
              ts.isPropertyAccessExpression(arg) &&
              this.checker.getSymbolAtLocation(arg.expression)?.valueDeclaration?.getSourceFile()
                .hasNoDefaultLib
            ) {
              const loc = locate(arg);
              return {
                op: 'lambda',
                value: '#item',
                args: [{ op: 'safeInteger', args: [{ op: 'var', value: '#item', args: [], loc }], loc }],
                loc,
              };
            }
            if (
              !ts.isArrowFunction(arg) ||
              arg.modifiers?.length ||
              arg.parameters.length > 3 ||
              (predicate && arg.parameters.length !== 1) ||
              arg.parameters.some(
                (param) =>
                  param.initializer ||
                  param.dotDotDotToken ||
                  (!ts.isIdentifier(param.name) &&
                    !(
                      ts.isArrayBindingPattern(param.name) &&
                      !predicate &&
                      param.name.elements.every(
                        (el) =>
                          ts.isBindingElement(el) &&
                          ts.isIdentifier(el.name) &&
                          !el.initializer &&
                          !el.dotDotDotToken &&
                          !el.propertyName,
                      )
                    )),
              )
            )
              return lower(arg);
            const returned = ts.isBlock(arg.body)
              ? arg.body.statements.length === 1 && ts.isReturnStatement(arg.body.statements[0])
                ? arg.body.statements[0].expression
                : undefined
              : arg.body;
            if (!returned) return lower(arg);
            const names = arg.parameters.map((param, i) =>
              ts.isIdentifier(param.name) ? param.name.text : '#tuple' + param.pos + '_' + i,
            );
            const patterns = arg.parameters.flatMap((param, i) =>
              !ts.isArrayBindingPattern(param.name)
                ? []
                : [
                    {
                      name: names[i],
                      loc: locate(param),
                      locals: param.name.elements.map((el) => ((el as ts.BindingElement).name as ts.Identifier).text),
                    },
                  ],
            );
            const introduced = [...names, ...patterns.flatMap((pattern) => pattern.locals)].filter(
              (name) => !this.locals.has(name),
            );
            for (const name of introduced) this.locals.add(name);
            let body = lower(returned);
            for (const pattern of patterns.reverse()) {
              const { name, loc, locals } = pattern;
              body = {
                op: 'unpackCallback',
                loc,
                args: [
                  { op: 'var', value: name, args: [], loc },
                  { op: 'lambda', argNames: locals, args: [body], loc },
                ],
              };
            }
            for (const name of introduced) this.locals.delete(name);
            return { op: 'lambda', value: names[0] ?? '', argNames: names, args: [body], loc: locate(arg) };
          });
          if (method.name.text === 'reduce' && args.length === 2)
            return make('fold', [lower(method.expression), ...args]);
          if (method.name.text === 'sort' && !predicate) {
            this.effects.add('input_mutation');
            return make('sortSequence',[lower(method.expression),...args]);
          }
          if (['set', 'add', 'delete'].includes(method.name.text)) this.effects.add('input_mutation');
          return make('method', [lower(method.expression), ...args], method.name.text);
        }
        if (
          !predicate &&
          spelling === 'Object.keys' &&
          node.arguments.length === 1 &&
          this.checker.getSymbolAtLocation(method.expression)?.valueDeclaration?.getSourceFile()
            .hasNoDefaultLib
        )
          return make('objectKeys', [lower(node.arguments[0])]);
        if ((spelling === 'Number.isSafeInteger' || spelling === 'Number.isInteger') &&
            ts.isIdentifier(method.expression) && node.arguments.length === 1 && !ts.isSpreadElement(node.arguments[0])) {
          const symbol = predicate
            ? this.checker.resolveName('Number', this.binding.declaration.body, ts.SymbolFlags.Value, false)
            : this.checker.getSymbolAtLocation(method.expression);
          const decl = symbol?.valueDeclaration;
          if (decl && this.program.isSourceFileDefaultLibrary(decl.getSourceFile()))
            return make(spelling === 'Number.isSafeInteger' ? 'safeInteger' : 'isInteger', [lower(node.arguments[0])]);
        }
        if (
          !predicate &&
          ts.isIdentifier(method.expression) &&
          method.expression.text === 'Promise' &&
          this.checker.getSymbolAtLocation(method.expression)?.valueDeclaration?.getSourceFile()
            .hasNoDefaultLib &&
          ['resolve', 'reject'].includes(method.name.text) &&
          ts.isAwaitExpression(node.parent) &&
          node.arguments.length === 1
        )
          return make('call', node.arguments.map(lower), '@Promise.' + method.name.text);
        if (
          spelling === 'Array.isArray' &&
          (predicate ||
            this.checker.getSymbolAtLocation(method.expression)?.valueDeclaration?.getSourceFile()
              .hasNoDefaultLib) &&
          node.arguments.length === 1
        )
          return make('isArray', [lower(node.arguments[0])]);
      }
      if (!predicate && !node.arguments.some(ts.isSpreadElement)) {
        const target = ts.isParenthesizedExpression(node.expression) ? node.expression.expression : node.expression;
        const declaration = ts.isIdentifier(target) ? this.checker.getSymbolAtLocation(target)?.valueDeclaration : undefined;
        if (ts.isArrowFunction(target) || (declaration && ts.isVariableDeclaration(declaration) &&
            declaration.initializer && ts.isArrowFunction(declaration.initializer) && this.locals.has(declaration.name.getText())))
          return make('invoke', [lower(target), ...node.arguments.map(lower)]);
      }
      if (!spelling) return unsupported('Dynamic call target');
      if (predicate && spelling === 'old' && node.arguments.length === 1)
        return make('old', [lower(node.arguments[0])]);
      let target: string | undefined;
      if (!predicate) {
        // A matching call signature alone can belong to a callback of type `typeof f`.
        // Bind only direct function symbols, including imported aliases and const arrows.
        let symbol = this.checker.getSymbolAtLocation(node.expression);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = this.checker.getAliasedSymbol(symbol);
        for (const declaration of symbol?.declarations ?? []) {
          if (ts.isFunctionDeclaration(declaration)) target = this.resolved.get(declaration);
          if (ts.isVariableDeclaration(declaration) && declaration.initializer)
            target = this.resolved.get(declaration.initializer);
          if (target) break;
        }
        if (method?.expression.kind === ts.SyntaxKind.ThisKeyword && this.fn.receiver) {
          const decl = this.checker.getSymbolAtLocation(method.name)?.valueDeclaration;
          if (decl && ts.isMethodDeclaration(decl) && decl.parent === this.binding.declaration.parent) {
            target = this.resolved.get(decl);
            if (target) {
              this.callees.add(target);
              return make('call', [lower(method.expression), ...node.arguments.map(lower)], target);
            }
          }
        }
        if (target) this.callees.add(target);
        else this.effects.add('foreign');
      }
      return make('call', node.arguments.map(lower), target ?? spelling);
    }
    return unsupported(`Unsupported TypeScript expression ${ts.SyntaxKind[node.kind]}`);
  }

  moduleBindings() {
    return moduleBindings(this.sf, this.checker, node => this.expr(node));
  }

  private contractType(expr: Expr): Type | undefined {
    if (expr.op === 'var') return this.parameterTypes.get(String(expr.value));
    if (expr.op === 'int') return { kind: 'Int' };
    if (expr.op === 'float' || expr.op === 'compilerEnum') return { kind: 'Float64' };
    if (expr.op === 'field') {
      const base = this.contractType(expr.args[0]);
      if (base?.kind === 'Record') return base.fields[String(expr.value)];
    }
    if (['+', '-', '*', 'neg', 'old', 'truncdiv', 'truncmod'].includes(expr.op))
      return this.contractType(expr.args[0]);
    return undefined;
  }

  private localAssumption(
    call: ts.CallExpression,
    expr: Expr,
    statement: ts.Statement,
    variable: string,
  ): void {
    if (expr.op !== 'call') return;
    const comments = ts.getTrailingCommentRanges(this.sf.text, statement.end) ?? [];
    const annotation = comments.find((r) =>
      /^\/\/\s*@verify\s+assume:/.test(this.sf.text.slice(r.pos, r.end)),
    );
    if (!annotation) return;
    const scope = this.range(call.getStart(this.sf), annotation.end);
    if (
      String(expr.value).includes('::') ||
      (ts.isVariableStatement(statement) && statement.declarationList.declarations.length !== 1)
    ) {
      this.result.diagnostics.push({
        message: 'Call-site assumption requires a single assigned opaque call',
        loc: scope,
      });
      return;
    }
    const raw = this.sf.text.slice(annotation.pos, annotation.end);
    const prefix = /^\/\/\s*@verify\s+assume:\s*/.exec(raw)![0];
    const payload = raw.slice(prefix.length);
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, payload);
    const parts: string[] = [];
    let partStart = 0;
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
      if (token === ts.SyntaxKind.SemicolonToken) {
        parts.push(payload.slice(partStart, scanner.getTokenPos()).trim());
        partStart = scanner.getTextPos();
      }
    }
    parts.push(payload.slice(partStart).trim());
    const text = parts[0];
    if (!text) {
      this.result.diagnostics.push({
        message: 'Missing call-site assumption',
        loc: this.range(annotation.pos, annotation.end),
      });
      return;
    }
    const start = annotation.pos + raw.indexOf(text, prefix.length);
    const loc = scope;
    const name = `${this.fn.name}@${loc.line}:${loc.column}`;
    const claimed = this.parsedExpr(text, start, variable);
    const names = new Set<string>();
    const params = call.arguments.map((arg, index) => {
      let name = ts.isIdentifier(arg) ? arg.text : '';
      if (!name || name === 'result' || names.has(name)) {
        name = `_arg${index}`;
        while (this.locals.has(name) || names.has(name)) name += '_';
      }
      names.add(name);
      return { name, type: this.typeAt(arg) };
    });
    const capture = (e: Expr) => {
      const id = String(e.value);
      if (e.op === 'var' && id !== 'result' && !names.has(id) && this.locals.has(id)) {
        const symbol = this.checker.getSymbolsInScope(call, ts.SymbolFlags.Value).find((s) => s.name === id);
        if (symbol) {
          const type = describeType(this.checker, this.checker.getTypeOfSymbolAtLocation(symbol, call), call);
          params.push({ name: id, type });
          expr.args.push({ ...e, type });
          names.add(id);
        }
      }
      e.args.forEach(capture);
    };
    capture(claimed);
    let returns = this.typeAt(expr.awaited ? call.parent : call);
    if (returns.kind === 'Unknown' && ts.isVariableDeclaration(call.parent) && call.parent.type) {
      returns = this.typeAt(call.parent.type);
    }
    const fn: Fn = {
      name,
      symbol: `${this.result.file}::${name}`,
      async: expr.awaited,
      language: 'typescript',
      loc,
      params,
      returns,
      body: [],
      effect: 'foreign',
      clauses: [
        {
          kind: 'ensure',
          text: `ensure ${text}`,
          reject: false,
          expr: claimed,
          loc: this.range(start, start + text.length),
        },
      ],
      unsafe: true,
      intent: 'proved',
    };
    for (const part of parts.slice(1)) {
      if (part === 'pure') fn.modifies = 'none';
      else if (part.startsWith('modifies ')) fn.modifies = part.slice(9).trim();
      else if (part.startsWith('raises ')) fn.raises = part.slice(7).trim();
      else if (/^reason\s*:/.test(part)) fn.trustReason = part.slice(part.indexOf(':') + 1).trim();
      else if (part) this.result.diagnostics.push({ message: `Unknown call-site directive: ${part}`, loc });
    }
    this.result.functions.push(fn);
    expr.value = fn.symbol;
  }

  private statements(nodes: readonly ts.Statement[]): Stmt[] {
    return nodes.flatMap((node) => this.statement(node));
  }
  private bindingSteps(pattern: ts.BindingName, value: Expr): Stmt[] {
    const loc = this.nodeLoc(pattern);
    if (ts.isIdentifier(pattern)) {
      if (!this.shadowed.has(pattern.text)) return [{kind:'assign',target:pattern.text,expr:value,loc}];
      return [{kind:'unsupported',reason:'Shadowed destructuring binding ' + pattern.text,loc}];
    }
    const array = ts.isArrayBindingPattern(pattern);
    const temp = '#binding' + pattern.pos;
    const ref: Expr = {op:'var',args:[],value:temp,loc};
    const steps: Stmt[] = [{kind:'assign', target:temp, expr:array ? {op:'arrayFrom',args:[value],loc} : value, loc}];
    const excluded: Expr[] = [];
    for (const [index, el] of pattern.elements.entries()) {
      if (ts.isOmittedExpression(el)) continue;
      const key = el.propertyName ?? el.name;
      if (!array && !ts.isIdentifier(key) && !ts.isStringLiteral(key))
        return [{kind:'unsupported',reason:'Computed destructuring key needs a modeled property',loc}];
      const field = !array && (ts.isIdentifier(key) || ts.isStringLiteral(key)) ? key.text : '';
      let access: Expr;
      if (el.dotDotDotToken) access = array ? {op:'sliceRest',args:[ref],value:String(index),loc}
        : {op:'objectRest',args:[ref,...excluded],loc};
      else if (array) access = {op:'index',args:[ref,{op:'float',args:[],value:String(index),loc}],loc};
      else {
        excluded.push({op:'str', value:field, args:[], loc});
        access = {op:'field',args:[ref],value:field,loc};
      }
      if (el.initializer) access = {op:'defaultValue',args:[access,this.expr(el.initializer)],loc};
      steps.push(...this.bindingSteps(el.name,access));
    }
    return steps;
  }
  private statement(node: ts.Statement): Stmt[] {
    const loc = this.nodeLoc(node);
    const unsupported = (reason: string): Stmt[] => {
      this.result.diagnostics.push({ message: reason, loc });
      this.effects.add('unknown');
      return [{ kind: 'unsupported', loc, reason }];
    };
    if (ts.isFunctionDeclaration(node) && this.fn.nested?.some((f) => f.symbol === this.resolved.get(node)))
      return [{ kind: 'pass', loc }];
    if (ts.isBlock(node)) return this.statements(node.statements);
    if (ts.isBreakStatement(node) && !node.label) return [{ kind: 'break', loc }];
    if (ts.isContinueStatement(node) && !node.label) return [{ kind: 'continue', loc }];
    if (ts.isForOfStatement(node)) {
      const decl = ts.isVariableDeclarationList(node.initializer) && node.initializer.declarations[0];
      if (
        !node.awaitModifier &&
        ts.isVariableDeclarationList(node.initializer) &&
        node.initializer.flags & ts.NodeFlags.BlockScoped &&
        decl &&
        (!ts.isIdentifier(decl.name) || !this.shadowed.has(decl.name.text))
      ) {
        const target = ts.isIdentifier(decl.name) ? decl.name.text : '#iteration' + decl.pos;
        const bindings = ts.isIdentifier(decl.name) ? [] : this.bindingSteps(decl.name,{op:'var',value:target,args:[],loc});
        return [
          {
            kind: 'each',
            target,
            expr: this.expr(node.expression),
            body: [...bindings, ...this.statement(node.statement)],
            loc,
          },
        ];
      }
      return unsupported('Unsupported iteration binding or asynchronous iterator');
    }
    if (ts.isVariableStatement(node)) {
      return node.declarationList.declarations.flatMap((decl) => {
        if (
          decl.initializer &&
          (ts.isArrayBindingPattern(decl.name) || ts.isObjectBindingPattern(decl.name))
        ) {
          return this.bindingSteps(decl.name,this.expr(decl.initializer));
        }
        if (ts.isIdentifier(decl.name) && !decl.initializer && node.declarationList.flags & ts.NodeFlags.Let &&
            !this.shadowed.has(decl.name.text)) {
          const loc=this.nodeLoc(decl);
          this.effects.add('local_mutation');
          return [{kind:'assign',target:decl.name.text,expr:{op:'undefined',args:[],loc},loc}];
        }
        if (!ts.isIdentifier(decl.name) || !decl.initializer)
          return unsupported('Unsupported binding or uninitialized declaration');
        const expr = this.expr(decl.initializer);
        const initializer = ts.isAwaitExpression(decl.initializer)
          ? decl.initializer.expression
          : decl.initializer;
        if (ts.isCallExpression(initializer)) this.localAssumption(initializer, expr, node, decl.name.text);
        this.effects.add('local_mutation');
        return [{ kind: 'assign', target: decl.name.text, expr, loc: this.nodeLoc(decl) }];
      });
    }
    if (ts.isSwitchStatement(node)) {
      const target = '#selection' + node.pos;
      const subject: Expr = { op: 'var', value: target, args: [], loc };
      return [{
        kind: 'select', selection: 'fallthrough', target, expr: this.expr(node.expression), loc,
        body: node.caseBlock.clauses.map(clause => {
          const loc = this.nodeLoc(clause);
          return { kind: 'case', loc, body: this.statements(clause.statements),
            ...(ts.isCaseClause(clause) ? { expr: { op: '==', args: [subject, this.expr(clause.expression)], loc } } : {}) };
        }),
      }];
    }
    if (ts.isIfStatement(node))
      return [
        {
          kind: 'if',
          expr: this.expr(node.expression),
          body: this.statement(node.thenStatement),
          otherwise: node.elseStatement ? this.statement(node.elseStatement) : [],
          loc,
        },
      ];
    if (ts.isReturnStatement(node))
      return [
        {
          kind: 'return',
          expr: node.expression ? this.expr(node.expression) : { op: 'undefined', args: [], loc },
          loc,
        },
      ];
    if (ts.isThrowStatement(node)) {
      const thrown = node.expression;
      if (
        (ts.isNewExpression(thrown) || ts.isCallExpression(thrown)) &&
        ts.isIdentifier(thrown.expression) &&
        ['Error', 'RangeError', 'TypeError', 'ReferenceError', 'SyntaxError'].includes(
          thrown.expression.text,
        ) &&
        this.checker
          .getSymbolAtLocation(thrown.expression)
          ?.declarations?.some((d) => d.getSourceFile().hasNoDefaultLib) &&
        (thrown.arguments?.length ?? 0) <= 1
      )
        return [
          ...(thrown.arguments ?? [])
            .filter((arg) => !ts.isStringLiteralLike(arg))
            .map((arg) => ({
              kind: 'expr' as const,
              expr: { op: 'errorMessage', args: [this.expr(arg)], loc: this.nodeLoc(arg) },
              loc: this.nodeLoc(arg),
            })),
          { kind: 'raise', reason: thrown.expression.text, loc },
        ];
      return unsupported('Unmodeled thrown value or constructor');
    }
    if (ts.isTryStatement(node))
      return [
        {
          kind: 'try',
          body: this.statement(node.tryBlock),
          handlers: node.catchClause ? [{ type: '*', body: this.statement(node.catchClause.block) }] : [],
          final: node.finallyBlock ? this.statement(node.finallyBlock) : [],
          loc,
        },
      ];
    if (ts.isExpressionStatement(node)) {
      const e = node.expression;
      if (
        ts.isBinaryExpression(e) &&
        e.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        e.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        const target = staticPath(e.left);
        if (!target) return unsupported('Unmodeled assignment target');
        let expr = this.expr(e.right);
        const compound: Partial<Record<ts.SyntaxKind, string>> = {
          [ts.SyntaxKind.PlusEqualsToken]: '+',
          [ts.SyntaxKind.MinusEqualsToken]: '-',
          [ts.SyntaxKind.AsteriskEqualsToken]: '*',
        };
        if (e.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
          const op = compound[e.operatorToken.kind];
          if (!op) return unsupported('Unsupported compound assignment');
          expr = { op, args: [this.expr(e.left), expr], loc: this.nodeLoc(e) };
        } else if (ts.isCallExpression(e.right) && ts.isIdentifier(e.left))
          this.localAssumption(e.right, expr, node, target);
        const root = target.split('.')[0];
        this.effects.add(
          !this.locals.has(root)
            ? 'global_state'
            : target.includes('.')
              ? 'input_mutation'
              : 'local_mutation',
        );
        return [{ kind: 'assign', target, expr, loc }];
      }
      return [{ kind: 'expr', expr: this.expr(e), loc }];
    }
    if (ts.isEmptyStatement(node)) return [{ kind: 'pass', loc }];
    return unsupported(`Unsupported TypeScript statement ${ts.SyntaxKind[node.kind]}`);
  }

  run(): Fn {
    const { owner, declaration } = this.binding;
    const comments = ts.getLeadingCommentRanges(this.sf.text, owner.getFullStart()) ?? [];
    for (const comment of comments)
      contract(
        this.fn,
        commentLines(this.sf.text.slice(comment.pos, comment.end), comment.pos),
        this.parsedExpr,
        this.range,
        this.result.diagnostics,
      );
    let body = declaration.body!;
    // A tail call to a zero-argument arrow has the same return and exception exits as the enclosing body.
    if (ts.isBlock(body) && body.statements.length === 1 && ts.isReturnStatement(body.statements[0])) {
      const returned = body.statements[0].expression;
      if (returned && ts.isCallExpression(returned) && !returned.arguments.length &&
          ts.isParenthesizedExpression(returned.expression)) {
        const invoked = returned.expression.expression;
        if (ts.isArrowFunction(invoked) && !invoked.modifiers?.length && !invoked.parameters.length &&
            !declaration.parameters.length)
          body = invoked.body;
      }
    }
    const collect = (n: ts.Node) => {
      if (ts.isFunctionLike(n)) return;
      if ((ts.isVariableDeclaration(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name)) {
        if (this.locals.has(n.name.text)) this.shadowed.add(n.name.text);
        this.locals.add(n.name.text);
      }
      ts.forEachChild(n, collect);
    };
    collect(body);
    if (!this.fn.captures && ts.isBlock(body)) {
      for (const node of body.statements) {
        if (!ts.isFunctionDeclaration(node) || !node.name || !node.body || this.locals.has(node.name.text))
          continue;
        const symbol = this.fn.symbol + '.' + node.name.text + '@' + node.pos;
        const bindings = new Map(this.resolved).set(node, symbol);
        const nested = new Lowering(
          { declaration: node, owner: node, name: node.name.text, symbol },
          this.result,
          this.program,
          bindings,
        );
        const captures = new Set<string>();
        const collectCapture = (ref: ts.Node) => {
          if (ts.isIdentifier(ref) && this.locals.has(ref.text)) {
            const decl = this.checker.getSymbolAtLocation(ref)?.valueDeclaration;
            if (
              decl &&
              decl.pos >= declaration.pos &&
              decl.end <= declaration.end &&
              !(decl.pos >= node.pos && decl.end <= node.end)
            )
              captures.add(ref.text);
          }
          ts.forEachChild(ref, collectCapture);
        };
        collectCapture(node.body);
        nested.fn.captures = [...captures];
        for (const name of captures) nested.locals.add(name);
        (this.fn.nested ??= []).push(nested.run());
        // A nested binding is visible only in this function's lexical scope.
        this.resolved = bindings;
        this.effects.add(nested.fn.effect);
        for (const callee of nested.callees) if (callee !== symbol) this.callees.add(callee);
      }
    }
    for (const p of declaration.parameters) {
      if (!ts.isIdentifier(p.name)) continue;
      if (p.initializer || p.questionToken) {
        const value = p.initializer
          ? this.expr(p.initializer)
          : { op: 'undefined', args: [], loc: this.nodeLoc(p) };
        (this.fn.defaults ??= {})[p.name.text] = value;
      }
    }
    if (
      declaration.asteriskToken ||
      declaration.modifiers?.some((m) => m.kind === ts.SyntaxKind.Decorator) ||
      declaration.parameters.some(
        (p) =>
          !ts.isIdentifier(p.name) ||
          p.dotDotDotToken ||
          (p.initializer &&
            !(ts.isArrayLiteralExpression(p.initializer) && !p.initializer.elements.length) &&
            !(ts.isObjectLiteralExpression(p.initializer) && !p.initializer.properties.length) &&
            !['int', 'float', 'bool', 'str', 'null', 'undefined'].includes(
              this.fn.defaults![p.name.text].op,
            )),
      )
    ) {
      this.fn.body = [
        {
          kind: 'unsupported',
          reason: 'Generator, decorator, rest, destructured parameter or nonliteral default',
          loc: this.fn.loc,
        },
      ];
      this.effects.add('unknown');
    } else
      this.fn.body = ts.isBlock(body)
        ? this.statements(body.statements)
        : [{ kind: 'return', expr: this.expr(body), loc: this.nodeLoc(body) }];
    if (this.hoistedCallables.size) {
      const bindings: Stmt[] = [...this.hoistedCallables].map(([target, fn]) => ({
        kind: 'assign', target, loc: fn.loc, expr: { op: 'namedClosure', value: fn.symbol, args: [], loc: fn.loc },
      }));
      this.fn.body.unshift(...bindings);
    }
    this.fn.effect =
      ['unknown', 'global_state', 'input_mutation', 'foreign', 'local_mutation'].find((e) =>
        this.effects.has(e),
      ) ?? 'pure';
    return this.fn;
  }
}

function staticInitializer(node: ts.Expression): boolean {
  if (
    ts.isLiteralExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind)
  )
    return true;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken)
    return staticInitializer(node.operand);
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(staticInitializer);
  if (ts.isObjectLiteralExpression(node))
    return node.properties.every(
      (p) =>
        ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && staticInitializer(p.initializer),
    );
  return false;
}

function moduleEffects(node: ts.Statement): boolean {
  if (ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression)) return false;
  if (ts.isVariableStatement(node))
    return node.declarationList.declarations.some((d) => d.initializer && !staticInitializer(d.initializer));
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isImportDeclaration(node) ||
    ts.isExportDeclaration(node) ||
    ts.isEmptyStatement(node)
  )
    return false;
  if (ts.isClassDeclaration(node))
    return Boolean(
      node.heritageClauses?.some((c) => c.token === ts.SyntaxKind.ExtendsKeyword) ||
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.Decorator) ||
        node.members.some(
          (m) =>
            ts.isClassStaticBlockDeclaration(m) ||
            (m.name && ts.isComputedPropertyName(m.name)) ||
            (ts.isPropertyDeclaration(m) && m.initializer && !staticInitializer(m.initializer)),
        ),
    );
  return true;
}

export function extractTypeScript(files: Map<string, string>): SourceIR[] {
  const program = createSnapshotProgram(files);
  const entries = [...files.keys()].map((file) => {
    const sf = program.getSourceFile(path.resolve(file))!;
    return { file, sf, defs: bindings(sf, file) };
  });
  const resolved = new Map(
    entries.flatMap((entry) => entry.defs.map((b) => [b.declaration, b.symbol] as const)),
  );
  const calls = new Map<string, Set<string>>();
  const results = entries.map(({ file, sf, defs }) => {
    const result: SourceIR = { version: 1, file, functions: [], diagnostics: [] };
    for (const d of program.getSyntacticDiagnostics(sf)) {
      const from = sf.getLineAndCharacterOfPosition(d.start ?? 0),
        to = sf.getLineAndCharacterOfPosition((d.start ?? 0) + (d.length ?? 0));
      result.diagnostics.push({
        message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
        loc: {
          file,
          line: from.line + 1,
          column: from.character + 1,
          endLine: to.line + 1,
          endColumn: to.character + 1,
        },
      });
    }
    // Compiler error recovery can invent identifiers or omit a statement. Do not prove that synthetic program.
    if (result.diagnostics.length) return result;
    for (const comment of ts.getLeadingCommentRanges(sf.text, 0) ?? []) {
      const text = sf.text.slice(comment.pos, comment.end),
        lines = commentLines(text, comment.pos);
      if (lines.some((l) => /^@module\b/.test(l.text)))
        result.moduleSpec = text.replace(/^\/\*+|\*\/$/g, '').replace(/^[\t ]*\* ?/gm, '');
    }
    if (result.moduleSpec)
      for (const statement of sf.statements.filter(moduleEffects)) {
        const from = sf.getLineAndCharacterOfPosition(statement.getStart(sf)),
          to = sf.getLineAndCharacterOfPosition(statement.end);
        result.diagnostics.push({
          message: 'Unbound executable statement at module scope',
          loc: {
            file,
            line: from.line + 1,
            column: from.character + 1,
            endLine: to.line + 1,
            endColumn: to.character + 1,
          },
        });
      }
    if (defs[0]) result.moduleBindings = new Lowering(defs[0], result, program, resolved).moduleBindings();
    for (const binding of defs) {
      const lower = new Lowering(binding, result, program, resolved);
      result.functions.push(lower.run());
      calls.set(binding.symbol, lower.callees);
    }
    return result;
  });
  const functions = new Map(
    results.flatMap((result) => result.functions.map((fn) => [fn.symbol, fn] as const)),
  );
  const severity = ['pure', 'local_mutation', 'foreign', 'input_mutation', 'global_state', 'unknown'];
  let changed: boolean;
  do {
    changed = false;
    for (const [caller, callees] of calls) {
      const fn = functions.get(caller)!;
      for (const callee of callees) {
        const effect = functions.get(callee)?.effect ?? 'unknown';
        if (severity.indexOf(effect) > severity.indexOf(fn.effect)) {
          fn.effect = effect;
          changed = true;
        }
      }
    }
  } while (changed);
  return results;
}
