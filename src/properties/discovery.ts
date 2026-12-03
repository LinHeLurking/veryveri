import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

function importsRegistrations(file: string): boolean {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  if (!source.statements.some(s => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) &&
      s.moduleSpecifier.text === 'veryveri')) return false;
  function visit(node: ts.Node): true | undefined {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ['model', 'property', 'unsafe_property'].includes(node.expression.name.text)) return true;
    return ts.forEachChild(node, visit);
  }
  return !!visit(source);
}

/** Directory discovery reads syntax only. A named test file is collected even when malformed. */
export function testEntries(files: string[], explicit: string[]): string[] {
  const named = new Set(explicit.map(f => resolve(f)));
  const selected = new Set<string>();
  const python: string[] = [];
  for (const name of files) {
    const file = resolve(name);
    if (named.has(file) || /\.verify\.(?:py|[cm]?tsx?)$/.test(file)) selected.add(file);
    else if (file.endsWith('.py')) python.push(file);
    else if (importsRegistrations(file)) selected.add(file);
  }
  if (python.length) {
    const helper = fileURLToPath(new URL('../../src/frontends/test_entries.py', import.meta.url));
    const run = spawnSync('python3', ['-I', helper], {input: JSON.stringify(python), encoding: 'utf8'});
    if (run.error || run.status !== 0) throw Error(`Python test discovery failed: ${run.error?.message ?? run.stderr}`);
    for (const file of JSON.parse(run.stdout) as string[]) selected.add(file);
  }
  return files.map(name => resolve(name)).filter(file => selected.has(file));
}
