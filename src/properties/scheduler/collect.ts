import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import type { RunContext } from '../../ir.js';
import type { SchedulerIR } from './ir.js';
import { lowerSession } from './lower.js';
import { isSessionSpec, registration } from './spec.js';
import { checkSyntax, location, MissingSemantics, parse } from './syntax.js';

function snapshot(file: string, sources: RunContext['sources']) {
  const absolute = resolve(file);
  const local = relative(process.cwd(), absolute).split(sep).join('/');
  const key = sources.has(file) ? file : sources.has(local) ? local : absolute;
  const text = sources.get(key) ?? readFileSync(absolute, 'utf8');
  sources.set(key, text);
  return parse(key, text);
}

export function collectScheduler(file: string, { sources }: Pick<RunContext, 'sources'>): SchedulerIR | null {
  if (!/\.(?:[cm]?ts|tsx)$/.test(file)) return null;
  const spec = snapshot(file, sources);
  if (!isSessionSpec(spec)) return null;
  const origin = location(spec);
  const ir: SchedulerIR = { entry: spec.fileName, typescriptVersion: ts.version, origin, operation: origin,
    environment: origin, sourceMap: [origin], fragment: null, diagnostic: null };
  try {
    checkSyntax(spec);
    const decl = registration(spec);
    ir.origin = location(decl.goal);
    ir.operation = location(decl.op);
    ir.environment = location(decl.environment);
    ir.sourceMap = [ir.origin, ir.operation, location(decl.initial), ir.environment];
    const production = snapshot(decl.path, sources);
    checkSyntax(production);
    ir.fragment = lowerSession(production);
    ir.sourceMap.push(...Object.values(ir.fragment.sites));
  } catch (error) {
    if (!(error instanceof MissingSemantics) && !(error instanceof Error && 'code' in error)) throw error;
    const loc = error instanceof MissingSemantics ? location(error.node) : ir.operation;
    ir.diagnostic = { message: error.message, loc };
    ir.sourceMap.push(loc);
  }
  return ir;
}
