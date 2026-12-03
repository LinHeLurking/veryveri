import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extract } from '../../frontends/index.js';
import type { Evidence, Loc, RunContext, SourceIR } from '../../ir.js';
import { checkModels } from '../../machine/index.js';
import { digest } from '../../report.js';
import { collectTS } from './typescript.js';
import { lowerModel } from './model.js';
import type { Registration } from './model.js';

function collectPython(file: string, snapshots: Map<string, string>): Registration | null {
  const helper = ['../../frontends/temporal.py', '../../../src/frontends/temporal.py']
    .map((p) => fileURLToPath(new URL(p, import.meta.url)))
    .find((p) => existsSync(p));
  if (!helper) throw Error('Missing Python temporal model frontend');
  const run = spawnSync('python3', ['-IB', helper], {
    input: JSON.stringify({
      file,
      sources: Object.fromEntries([...snapshots].filter(([p]) => p.endsWith('.py'))),
    }),
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (run.status !== 0 || run.error)
    throw Error(`Python model collection failed: ${run.error?.message ?? run.stderr}`);
  return JSON.parse(run.stdout);
}

export interface TemporalProgram {
  version: 1;
  language: 'python' | 'typescript';
  entry: string;
  models: Registration['models'];
  modules: SourceIR[];
  sources: Record<string, { sha256: string; artifact: string }>;
}

/** Collect registered models and their source-bound operation bodies from the same snapshots. */
export function collectTemporal(file: string, ctx: RunContext): TemporalProgram | null {
  file = path.relative(process.cwd(), path.resolve(file));
  const snapshots = new Map(
    [...ctx.sources].map(([p, s]) => [path.relative(process.cwd(), path.resolve(p)), s]),
  );
  const text = snapshots.get(file) ?? readFileSync(file, 'utf8');
  if (!text.includes('model')) return null;
  snapshots.set(file, text);
  const parsed = file.endsWith('.py') ? collectPython(file, snapshots) : collectTS(file, snapshots);
  if (!parsed) return null;
  const files = Object.entries(parsed.sources);
  const sources = Object.fromEntries(
    files.map(([p, s]) => {
      ctx.sources.set(p, s);
      return [p, { sha256: digest(s), artifact: ctx.artifact(path.basename(p), s) }];
    }),
  );
  const irs = extract(
    files.map(([p]) => p),
    new Map(files),
  );
  const tests = new Set(parsed.testFunctions);
  // Decorated property functions register separate claims and are never invoked by the modeled environment.
  for (const ir of irs) {
    const testLocs = ir.functions.filter((fn) => tests.has(fn.symbol)).map((fn) => fn.loc);
    ir.functions = ir.functions.filter((fn) => !tests.has(fn.symbol));
    ir.diagnostics = ir.diagnostics.filter(
      (d) => !testLocs.some((l) => l.line <= d.loc.line && d.loc.endLine <= l.endLine),
    );
  }
  function stamp(value: unknown) {
    if (!value || typeof value !== 'object') return;
    if ('file' in value && 'endColumn' in value) {
      const loc = value as Loc;
      loc.version = sources[loc.file].sha256;
    } else {
      for (const child of Object.values(value)) stamp(child);
    }
  }
  const invalid = parsed.models.find((model) => model.gaps.length);
  for (const model of parsed.models) {
    if (invalid && !model.gaps.length)
      model.gaps.push(`Unsupported sibling model registration at line ${invalid.loc.line}`);
    stamp(model);
  }
  return {
    version: 1,
    language: file.endsWith('.py') ? 'python' : 'typescript',
    entry: file,
    models: parsed.models,
    modules: irs,
    sources,
  };
}

/** Lower collected models to the finite relation and check each goal with TLC. */
export function analyzeTemporal(program: TemporalProgram, ctx: RunContext): Promise<Evidence[]> {
  const { modules: irs } = program;
  const entry = irs.find((ir) => ir.file === program.entry);
  if (!entry) throw Error(`Missing temporal entry module ${program.entry}`);
  const models = program.models.map((model) => {
    const spec = lowerModel(model);
    const functions = irs.flatMap((ir) => ir.functions.filter((fn) => spec.operations.includes(fn.symbol)));
    for (const fn of functions) {
      const type = fn.params[0]?.type;
      if (type?.kind === 'Record' && Object.keys(type.fields).some((f) => !Object.hasOwn(spec.initial, f)))
        spec.gaps.push(`incomplete initial record for ${fn.symbol}`);
    }
    // Every transitive dependency is part of the extraction, including files containing only types.
    for (const ir of irs)
      for (const d of ir.diagnostics) spec.gaps.push(`${d.loc.file}:${d.loc.line}: ${d.message}`);
    const modelArtifact = ctx.artifact(
      'native-model.json',
      JSON.stringify(
        {
          version: program.version,
          language: program.language,
          entry: program.entry,
          model,
          functions,
          sources: program.sources,
        },
        null,
        2,
      ),
    );
    return { ir: entry, spec, modelArtifact };
  });
  return checkModels(models, irs, ctx);
}
