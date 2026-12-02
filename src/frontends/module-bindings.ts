import ts from 'typescript';
import type { Expr, ModuleBinding } from '../ir.js';

// Keep the syntactic role of references even when their enclosing statement has
// no lowering. Otherwise an escape inside unsupported syntax would disappear.
export function moduleBindings(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  lower: (expr: ts.Expression) => Expr,
): Record<string, ModuleBinding> {
  const bindings = new Map<ts.Symbol, ModuleBinding>();
  const result: Record<string, ModuleBinding> = Object.create(null);
  const ownKeys = new Map<ModuleBinding, Set<string>>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer || !ts.isObjectLiteralExpression(decl.initializer)) continue;
      if (!decl.initializer.properties.every(p => ts.isPropertyAssignment(p) &&
          (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && ts.isLiteralExpression(p.initializer))) continue;
      const symbol = checker.getSymbolAtLocation(decl.name);
      if (!symbol) continue;
      const binding: ModuleBinding = {
        initializer: lower(decl.initializer),
        exported: !ts.isExternalModule(source) || !!statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword),
        uses: [],
      };
      ownKeys.set(binding, new Set(binding.initializer.args.map(p => String(p.value))));
      bindings.set(symbol, binding);
      result[decl.name.text] = binding;
    }
  }
  let dynamic = false;
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node)) {
      if (node.text === 'eval') dynamic = true;
      const symbol = ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : ts.isExportSpecifier(node.parent) ? checker.getExportSpecifierLocalTargetSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      const binding = symbol && bindings.get(symbol);
      if (binding && node !== (symbol.valueDeclaration as ts.VariableDeclaration).name) {
        const member = node.parent;
        let read = false;
        if ((ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) && member.expression === node) {
          const outer = member.parent;
          const keys = ownKeys.get(binding)!;
          const keyType = ts.isElementAccessExpression(member) ? checker.getTypeAtLocation(member.argumentExpression) : undefined;
          const own = ts.isPropertyAccessExpression(member) ? keys.has(member.name.text) :
            !!keyType && (keyType.isUnion() ? keyType.types : [keyType]).every(t => t.isStringLiteral() && keys.has(t.value));
          read = own && (ts.isReturnStatement(outer) ||
            (ts.isCallExpression(outer) && outer.arguments.some(arg => arg === member)) ||
            (ts.isBinaryExpression(outer) && (outer.right === member ||
              outer.operatorToken.kind < ts.SyntaxKind.FirstAssignment || outer.operatorToken.kind > ts.SyntaxKind.LastAssignment)) ||
            (ts.isVariableDeclaration(outer) && outer.initializer === member));
        }
        const use = read ? 'readMember' : 'other';
        if (!binding.uses.includes(use)) binding.uses.push(use);
      }
    }
    ts.forEachChild(node, visit);
  }
  if (bindings.size) visit(source);
  if (dynamic) for (const binding of bindings.values()) binding.uses.push('other');
  return result;
}
