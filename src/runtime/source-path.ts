import { statSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Resolve the relative ESM source import exactly as the concrete TS host will load it. */
export function resolveSourceImport(
  specifier: string,
  importer: string,
  isFile: (path: string) => boolean = path => !!statSync(path, { throwIfNoEntry: false })?.isFile(),
): string | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return;
  const url = new URL(specifier, pathToFileURL(importer));
  if (url.search || url.hash || url.pathname.endsWith('/')) return;
  let file: string;
  try {
    file = fileURLToPath(url);
  } catch {
    // Includes malformed percent escapes and encoded path separators.
    return;
  }
  if (file.includes('\0')) return;
  let source: string;
  switch (extname(file)) {
    case '.ts':
    case '.mts':
    case '.tsx':
      source = file;
      break;
    case '.mjs':
      source = file.slice(0, -4) + '.mts';
      break;
    case '.js':
      source = file.slice(0, -3) + '.ts';
      break;
    case '':
      source = file + '.ts';
      break;
    default:
      return;
  }
  if (
    !source.endsWith('.d.ts') &&
    !source.endsWith('.d.mts') &&
    isFile(source)
  ) {
    return source;
  }
}
