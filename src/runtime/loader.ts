import { readFileSync } from 'node:fs';
import type { LoadHook, ResolveHook } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { resolveSourceImport } from './source-path.js';

// The explicit host command executes the project's ESM modules in a child
// process. For relative './ledger.js' and './ledger.mjs' imports, the same
// resolver as the static collector prefers the adjacent .ts/.mts source even
// when an emitted JavaScript sibling exists.
export const resolve: ResolveHook = async (specifier, context, next) => {
  if (specifier === 'veryveri')
    return { url: new URL('./index.js', import.meta.url).href, shortCircuit: true };
  if (context.parentURL?.startsWith('file:')) {
    const source = resolveSourceImport(specifier, fileURLToPath(context.parentURL));
    if (source) return { url: pathToFileURL(source).href, shortCircuit: true };
  }
  return next(specifier, context);
};

export const load: LoadHook = async (url, context, next) => {
  if (!url.startsWith('file:') || !/\.(?:ts|mts|tsx)$/.test(url)) return next(url, context);
  const fileName = fileURLToPath(url);
  const result = ts.transpileModule(readFileSync(fileName, 'utf8'), {
    fileName,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      inlineSourceMap: true,
      inlineSources: true,
    },
  });
  return { format: 'module', source: result.outputText, shortCircuit: true };
};
