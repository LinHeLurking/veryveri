import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PropertyProgram } from './ir.js';

/** Parse the entry and its static local imports in an isolated interpreter. */
export function collectPython(file: string): PropertyProgram {
  const entry = resolve(file);
  const helper = ['../frontends/properties.py', '../../src/frontends/properties.py']
    .map(relative => fileURLToPath(new URL(relative, import.meta.url)))
    .find(candidate => existsSync(candidate));
  const run = helper ? spawnSync('python3', ['-I', helper, entry], {
    encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, timeout: 30_000,
  }) : undefined;
  if (run && run.status === 0) return JSON.parse(run.stdout) as PropertyProgram;
  return {
    version: 1, language: 'python', entry, sources: existsSync(entry) ? { [entry]: readFileSync(entry, 'utf8') } : {},
    functions: [], properties: [], diagnostics: [{
      message: `Python property extraction failed: ${run?.error?.message ?? run?.stderr.trim() ?? 'missing AST helper'}`,
      loc: { file: entry, line: 1, endLine: 1, column: 1, endColumn: 1 },
    }],
  };
}
