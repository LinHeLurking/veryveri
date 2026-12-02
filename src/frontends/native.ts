import ts from 'typescript';

// These compiler predicates test exactly one SyntaxKind. Some other is* helpers
// also inspect flags or the parent node, so spelling alone cannot identify them.
const nodeKinds = new Map<string, ts.SyntaxKind>([
  ['isIdentifier', ts.SyntaxKind.Identifier],
  ['isStringLiteral', ts.SyntaxKind.StringLiteral],
  ['isNumericLiteral', ts.SyntaxKind.NumericLiteral],
  ['isCallExpression', ts.SyntaxKind.CallExpression],
  ['isVariableStatement', ts.SyntaxKind.VariableStatement],
  ['isObjectLiteralExpression', ts.SyntaxKind.ObjectLiteralExpression],
  ['isArrayLiteralExpression', ts.SyntaxKind.ArrayLiteralExpression],
  ['isPropertyAccessExpression', ts.SyntaxKind.PropertyAccessExpression],
  ['isArrowFunction', ts.SyntaxKind.ArrowFunction],
  ['isFunctionExpression', ts.SyntaxKind.FunctionExpression],
  ['isFunctionDeclaration', ts.SyntaxKind.FunctionDeclaration],
  ['isBinaryExpression', ts.SyntaxKind.BinaryExpression],
  ['isPrefixUnaryExpression', ts.SyntaxKind.PrefixUnaryExpression],
  ['isClassDeclaration', ts.SyntaxKind.ClassDeclaration],
  ['isInterfaceDeclaration', ts.SyntaxKind.InterfaceDeclaration],
  ['isTypeAliasDeclaration', ts.SyntaxKind.TypeAliasDeclaration],
  ['isExportDeclaration', ts.SyntaxKind.ExportDeclaration],
  ['isExpressionStatement', ts.SyntaxKind.ExpressionStatement],
  ['isImportDeclaration', ts.SyntaxKind.ImportDeclaration],
  ['isEmptyStatement', ts.SyntaxKind.EmptyStatement],
  ['isTypeReferenceNode', ts.SyntaxKind.TypeReference],
  ['isQualifiedName', ts.SyntaxKind.QualifiedName],
]);

export function compilerPredicateKinds(name: string): number[] | undefined {
  const kind = nodeKinds.get(name);
  if (kind !== undefined) return [kind];
  if (name === 'isLiteralExpression')
    return Array.from(
      { length: ts.SyntaxKind.LastLiteralToken - ts.SyntaxKind.FirstLiteralToken + 1 },
      (_, i) => i + ts.SyntaxKind.FirstLiteralToken,
    );
}

function imported(node: ts.Expression, module: string, name: string, checker: ts.TypeChecker): boolean {
  if (ts.isIdentifier(node)) {
    const member = checker.getSymbolAtLocation(node)?.declarations?.find(ts.isImportSpecifier);
    const source = member?.parent.parent.parent.moduleSpecifier;
    return (
      !!member &&
      (member.propertyName ?? member.name).text === name &&
      !!source &&
      ts.isStringLiteral(source) &&
      source.text === module
    );
  }
  if (
    !ts.isPropertyAccessExpression(node) ||
    node.questionDotToken ||
    node.name.text !== name ||
    !ts.isIdentifier(node.expression)
  )
    return false;
  const namespace = checker.getSymbolAtLocation(node.expression)?.declarations?.find(ts.isNamespaceImport);
  const source = namespace?.parent.parent.moduleSpecifier;
  return !!source && ts.isStringLiteral(source) && source.text === module;
}

export function standardLibraryCall(node: ts.CallExpression, checker: ts.TypeChecker) {
  if (node.questionDotToken) return;
  if (
    imported(node.expression, 'node:path', 'dirname', checker) &&
    node.arguments.length === 1 &&
    !ts.isSpreadElement(node.arguments[0])
  )
    return { op: 'pathParent', arg: node.arguments[0] };
  const digest = node.expression;
  if (
    !ts.isPropertyAccessExpression(digest) ||
    digest.questionDotToken ||
    digest.name.text !== 'digest' ||
    node.arguments.length !== 1 ||
    !ts.isStringLiteral(node.arguments[0]) ||
    node.arguments[0].text !== 'hex'
  )
    return;
  const update = digest.expression;
  if (
    !ts.isCallExpression(update) ||
    update.questionDotToken ||
    update.arguments.length !== 1 ||
    ts.isSpreadElement(update.arguments[0]) ||
    !ts.isPropertyAccessExpression(update.expression) ||
    update.expression.questionDotToken ||
    update.expression.name.text !== 'update'
  )
    return;
  const create = update.expression.expression;
  if (
    ts.isCallExpression(create) &&
    !create.questionDotToken &&
    create.arguments.length === 1 &&
    ts.isStringLiteral(create.arguments[0]) &&
    create.arguments[0].text === 'sha256' &&
    imported(create.expression, 'node:crypto', 'createHash', checker)
  )
    return { op: 'sha256Hex', arg: update.arguments[0] };
}
