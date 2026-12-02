import { resolveModuleBindings } from '../function/module-bindings.js';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SourceIR } from '../ir.js';
import { extractTypeScript } from './typescript.js';

function pythonSources(input: Map<string, string>): SourceIR[] {
  const helper = ['./python.py', '../../src/frontends/python.py']
    .map((relative) => fileURLToPath(new URL(relative, import.meta.url)))
    .find((candidate) => existsSync(candidate));
  if (!helper) throw new Error('Python AST helper is missing from the veryveri package');
  const run = spawnSync('python3', ['-I', helper], {
    input: JSON.stringify(Object.fromEntries(input)),
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (run.error || run.status !== 0) {
    const message = `Python AST extraction failed: ${run.error?.message ?? run.stderr.trim()}`;
    return [...input.keys()].map((file) => ({
      version: 1,
      file,
      functions: [],
      diagnostics: [{ message, loc: { file, line: 1, endLine: 1, column: 1, endColumn: 1 } }],
    }));
  }
  return JSON.parse(run.stdout) as SourceIR[];
}

function stampRanges(value: unknown, version: string): void {
  if (!value || typeof value !== 'object') return;
  if (
    'file' in value &&
    typeof value.file === 'string' &&
    'endColumn' in value &&
    typeof value.endColumn === 'number'
  ) {
    Object.assign(value, { version });
  } else for (const child of Object.values(value)) stampRanges(child, version);
}

/** Extract exactly the supplied snapshots. Project code is parsed, never imported. */
export function extract(files: string[], sources: Map<string, string>): SourceIR[] {
  const snapshots = new Map([...sources].map(([name, source]) => [path.resolve(name), source]));
  const python = new Map<string, string>();
  const typescript = new Map<string, string>();
  const order = [
    ...new Set(files.map((file) => path.relative(process.cwd(), path.resolve(file)).split(path.sep).join('/'))),
  ];
  for (const file of order) {
    const source = snapshots.get(path.resolve(file));
    if (source === undefined) throw new Error(`No source snapshot provided for ${file}`);
    if (/\.pyi?$/.test(file)) python.set(file, source);
    else if (/\.(?:[cm]?ts|tsx)$/.test(file)) typescript.set(file, source);
    else throw new Error(`Unsupported source language for ${file}`);
  }
  const results = [
    ...(python.size ? pythonSources(python) : []),
    ...(typescript.size ? extractTypeScript(typescript) : []),
  ];
  const byFile = new Map(results.map((result) => [result.file, result]));
  return order.map((file) => {
    const result = byFile.get(file);
    if (!result) throw new Error(`Frontend did not return an IR for ${file}`);
    const version = createHash('sha256')
      .update(snapshots.get(path.resolve(file))!)
      .digest('hex');
    resolveModuleBindings(result);
    stampRanges(result, version);
    return Object.assign(result, { sourceVersion: version });
  });
}
