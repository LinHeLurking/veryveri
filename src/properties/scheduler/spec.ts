import ts from 'typescript';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveSourceImport } from '../../runtime/source-path.js';
import { block, need, statement, type Captures } from './syntax.js';

export function isSessionSpec(source: ts.SourceFile): boolean {
  const apis = new Set<string>(), sessions = new Set<string>();
  for (const s of source.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
    const verification = s.moduleSpecifier.text === 'veryveri';
    const bindings = s.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      if (verification) apis.add(bindings.name.text);
    } else for (const item of bindings.elements) {
      const name = (item.propertyName ?? item.name).text;
      if (verification && name === 'v') apis.add(item.name.text);
      if (!verification && name === 'Z3Session') sessions.add(item.name.text);
    }
  }
  function apiCall(n: ts.Node, name: string) {
    return ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === name &&
      ts.isIdentifier(n.expression.expression) && apis.has(n.expression.expression.text);
  }
  function marker(n: ts.Node): boolean | undefined {
    if (apiCall(n, 'serialUse')) return true;
    if (ts.isPropertyAccessExpression(n) && n.name.text === 'prototype' && ts.isIdentifier(n.expression) && sessions.has(n.expression.text)) return true;
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && sessions.has(n.expression.text)) return true;
    return ts.forEachChild(n, marker);
  }
  return source.statements.some(s => ts.isExpressionStatement(s) && apiCall(s.expression, 'model') && marker(s));
}

export function registration(source: ts.SourceFile) {
  let api: string | undefined;
  let session: { name: string; path: string } | undefined;
  let model: ts.ExpressionStatement | undefined;
  const names = new Set<string>();
  for (const s of source.statements) {
    if (!ts.isImportDeclaration(s)) {
      need(!model && ts.isExpressionStatement(s), s, 'unsupported top-level effect in session property');
      model = s as ts.ExpressionStatement;
      continue;
    }
    const clause = need(s.importClause, s, 'unsupported side-effect import in session property');
    const module = need(ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text, s, 'expected static module specifier');
    const imports = need(!clause.isTypeOnly && !clause.name && !s.attributes && clause.namedBindings, s, 'expected named runtime imports');
    const locals = ts.isNamespaceImport(imports) ? [imports.name] : imports.elements.map(item => item.name);
    need(locals.every(name => !name.text.startsWith('$')), imports, 'unsupported session binding name');
    if (module === 'veryveri' && ts.isNamespaceImport(imports)) {
      need(!api, s, 'duplicate verification API import');
      api = imports.name.text;
      need(!names.has(api), s, 'ambiguous session property binding');
      names.add(api);
    } else {
      need(ts.isNamedImports(imports), imports, 'unsupported session property import');
      for (const item of (imports as ts.NamedImports).elements) {
        const imported = (item.propertyName ?? item.name).text;
        need(!item.isTypeOnly && !names.has(item.name.text), item, 'ambiguous or erased session property binding');
        names.add(item.name.text);
        if (module === 'veryveri' && imported === 'v' && !api) api = item.name.text;
        else if (imported === 'Z3Session' && /^\.{1,2}\//.test(module) && !session) {
          const path = need(resolveSourceImport(module, source.fileName), s.moduleSpecifier,
            `unresolved or ambiguous TypeScript session runtime import ${module}`);
          // A normal ESM caller may load the exact specifier outside the verification loader.
          const runtimePath = fileURLToPath(new URL(module, pathToFileURL(source.fileName)));
          need(runtimePath === path || !existsSync(runtimePath), s.moduleSpecifier,
            `ambiguous session runtime import ${module}: runtime file competes with TypeScript source`);
          session = { name: item.name.text, path };
        } else need(false, item, 'unmodeled runtime import in session property');
      }
    }
  }
  const decl = need(model, source, 'missing session model registration');
  const v = need(api, source, 'missing verification API runtime binding');
  const cls = need(session, source, 'missing local Z3Session class binding');
  const { $config, $body } = statement(decl, `${v}.model($config, $body)`, 'unsupported session model registration');
  const options = need(ts.isObjectLiteralExpression($config) && $config, $config, 'session model requires explicit construction, submission bound, and reply environment');
  const values: Captures = Object.create(null);
  for (const prop of options.properties) {
    need(ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name), prop, 'unsupported session model option');
    const p = prop as ts.PropertyAssignment;
    const key = p.name.getText();
    need(['initial', 'submissions', 'environment'].includes(key) && !values[key], prop, 'unknown or duplicate session model option');
    values[key] = p.initializer;
  }
  need(values.submissions && ts.isNumericLiteral(values.submissions) && values.submissions.text === '2', options,
    'missing two-call submission bound');
  need(values.environment && ts.isStringLiteral(values.environment) && values.environment.text === 'delimitedReply', options,
    'missing delimitedReply subprocess environment semantics');
  const initial = values.initial;
  need(initial && ts.isArrowFunction(initial) && !initial.modifiers?.length && !initial.parameters.length &&
    ts.isNewExpression(initial.body) && ts.isIdentifier(initial.body.expression) && initial.body.expression.text === cls.name &&
    initial.body.arguments?.length === 1 && ts.isStringLiteral(initial.body.arguments[0]), options,
    'initial state must construct one fresh imported session with a literal executable');
  const [op, goal] = block($body, [], 2, 'session model must register the run operation and serial-use invariant');
  const { $op } = statement(op, `const $op = ${v}.operation(${cls.name}.prototype.run)`, 'operation must bind the imported class run method');
  need(ts.isIdentifier($op) && !$op.text.startsWith('$') && !names.has($op.text), $op, 'operation binding shadows a model import');
  statement(goal, `${v}.invariant(${v}.serialUse(${$op.getText()}, 'request'))`, 'missing source-bound request serial-use observation');
  return { path: cls.path, op, goal, initial, environment: values.environment };
}
