import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeEvidence } from '../evidence/index.js';
import { digest } from '../report.js';
import type { Evidence, Loc, RunContext, Type } from '../ir.js';
import type { HostMode, ReplayRequest, ReplayResult } from '../runtime/protocol.js';
import type { Observation } from '../runtime/registration.js';
import { assertionGoals, type NativeProperty, type PropertyProgram } from './ir.js';

export interface HostOptions {
  mode?: HostMode;
  skipAutomatic?: string[];
  witnesses?: Record<string, unknown[][]>;
}

function example(type: Type): unknown {
  switch (type.kind) {
    case 'String':
      return 'duplicate';
    case 'Int':
    case 'Float64':
      return 1;
    case 'Bool':
      return true;
    case 'Null':
      return null;
    case 'Literal':
      return type.values[0];
    case 'Seq':
      return [];
    case 'Record': {
      const entries = Object.entries(type.fields).map(([field, t]) => [field, example(t)] as const);
      if (entries.every(([, v]) => v !== undefined)) return Object.fromEntries(entries);
    }
  }
  return undefined;
}

function duplicateIdWitness(property: NativeProperty): unknown[][] {
  const sequence = property.params[0]?.type;
  if (property.params.length !== 1 || sequence?.kind !== 'Seq') return [];
  const row = sequence.items[0];
  if (row?.kind !== 'Record' || !Object.hasOwn(row.fields, 'id')) return [];
  const input = example(row);
  return input === undefined ? [] : [[[input, structuredClone(input)]]];
}

function predicate(program: PropertyProgram, loc: Loc): string {
  const source = program.sources[resolve(loc.file)] ?? program.sources[loc.file];
  if (!source) return 'v.ensure';
  const lines = source.split(/\r?\n/).slice(loc.line - 1, loc.endLine);
  if (!lines.length) return 'v.ensure';
  lines[lines.length - 1] = lines.at(-1)!.slice(0, loc.endColumn - 1);
  lines[0] = lines[0].slice(loc.column - 1);
  return lines.join('\n').trim() || 'v.ensure';
}

function observationLocation([file, line, column]: Observation): Loc {
  return {
    file: file.startsWith('file:') ? fileURLToPath(file) : resolve(file),
    line,
    column,
    endLine: line,
    endColumn: column + 1,
  };
}

function observationIndex(event: Loc, locations: Loc[]): number {
  const { file: path, line, column } = event;
  const candidates = locations
    .map((loc, index) => ({ loc, index }))
    .filter(({ loc }) => resolve(loc.file) === path && loc.line <= line && line <= loc.endLine);
  const matches = candidates.filter(
    ({ loc }) =>
      (line !== loc.line || column >= loc.column) && (line !== loc.endLine || column < loc.endColumn),
  );
  return matches.length === 1 ? matches[0].index : -1;
}

function evidence(
  program: PropertyProgram,
  ctx: RunContext,
  result: ReplayResult,
  version: string,
): Evidence[] {
  const property = program.properties.find((p) => p.name === result.name)!;
  const locations = assertionGoals(property).map((g) => g.loc);
  const staticCount = locations.length;
  // A callback can catch a failed ensure and return normally. Its recorded
  // observation remains evidence even when the collector cannot lower that site.
  for (const batch of result.batches) {
    for (const event of batch.events) {
      if (event[3]) continue;
      const loc = observationLocation(event);
      if (observationIndex(loc, locations) >= 0) continue;
      const source = program.sources[loc.file];
      if (source !== undefined) loc.version = digest(source);
      locations.push(loc);
    }
  }
  const artifact = ctx.artifact(
    'host-replay.json',
    JSON.stringify({ entry: program.entry, runtime: version, ...result }),
  );
  if (!locations.length)
    return [
      makeEvidence({
        symbol: property.name,
        judgment: `host_${result.mode}_registration`,
        predicate: 'v.ensure',
        source_origin: property.loc,
        stop_reason: result.incomplete ?? 'No source-mapped assertion to observe',
        backend_artifact: artifact,
      }),
    ];
  const batches = result.batches.map((batch) => ({
    ...batch,
    sites: batch.events.map((event) => observationIndex(observationLocation(event), locations)),
  }));
  return locations.map((loc, index) => {
    const counts = { attempted: 0, passed: 0, failed: 0, rejected: 0, errors: 0, skipped: 0 };
    const gaps = new Set<string>();
    if (result.incomplete) gaps.add(result.incomplete);
    if (index >= staticCount) {
      gaps.add('Assertion observed by the host outside the statically collected steps');
      for (const step of property.steps) if (step.kind === 'unsupported') gaps.add(step.reason);
      if (!loc.version) gaps.add('The dynamically loaded assertion source was not statically archived');
    }
    let counterexample: unknown = null;
    for (const batch of batches) {
      counts.attempted += batch.count;
      const events = batch.events.filter((_, i) => batch.sites[i] === index);
      if (batch.sites.some((site) => site < 0 || site >= staticCount))
        gaps.add('An executed v.ensure call fell outside the statically collected steps');
      if (events.some((event) => !event[3])) {
        counts.failed += batch.count;
        counterexample ??= {
          inputs: Object.fromEntries(property.params.map((p, i) => [p.name, batch.args?.[i]])),
          result: false,
        };
      } else if (batch.outcome === 'error') {
        counts.errors += batch.count;
        gaps.add(batch.error ?? 'Host callback threw');
      } else if (events.length) counts.passed += batch.count;
      else if (batch.outcome === 'rejected') counts.rejected += batch.count;
      else counts.skipped += batch.count;
    }
    if (!counts.attempted) gaps.add('No concrete inputs were executed');
    if (counts.skipped) gaps.add('An accepted input returned without reaching this assertion');
    if (counts.attempted && counts.rejected === counts.attempted)
      gaps.add('All concrete inputs were rejected by v.require');
    const complete = gaps.size === 0 && counts.passed > 0 && !counts.failed;
    const finite = result.mode === 'finite';
    const reason = counterexample
      ? 'Concrete host execution reproduced a failed v.ensure'
      : complete
        ? `${finite ? 'Exhausted declared finite domain' : 'Tested concrete inputs'} (${counts.passed} reached this assertion)`
        : [...gaps].join('; ');
    return makeEvidence({
      symbol: property.name,
      judgment: `host_${result.mode}`,
      source_origin: loc,
      source_map: [property.loc, loc],
      predicate:
        index < staticCount
          ? predicate(program, loc)
          : program.sources[loc.file]?.split(/\r?\n/)[loc.line - 1]?.trim() || 'v.ensure',
      observation_events: ['ensure'],
      applicability: 'inputs reaching this v.ensure after preceding v.require checks',
      scope: finite ? 'author-declared finite positional argument tuples' : 'executed concrete host inputs',
      bounds: finite
        ? { cases: counts.attempted, domain: 'declared finite iterable', input_sha256: result.inputDigest }
        : null,
      target_level: finite ? 'bounded_proved' : 'proved',
      own_level: complete && finite ? 'bounded_proved' : null,
      policy_result: counterexample ? 'violated' : complete && finite ? 'satisfied' : 'unknown',
      assumptions: [
        'Trusted synchronous host execution with deterministic inputs and module state',
        ...(program.language === 'typescript'
          ? ['Relative .js/.mjs imports prefer adjacent .ts/.mts source files when present']
          : []),
      ],
      coverage_gaps: [...gaps],
      completion: complete || counterexample !== null,
      counterexample,
      explored_states_or_depth: counts,
      backend_artifact: artifact,
      stop_reason: reason,
      tool_versions: { [program.language === 'python' ? 'python' : 'node']: version },
    });
  });
}

/** Import trusted native tests only on the explicit host path. Static collectors never call this function. */
export async function analyzeHost(
  program: PropertyProgram,
  ctx: RunContext,
  options: HostOptions = {},
): Promise<Evidence[]> {
  if (!program.properties.length) return [];
  const request: ReplayRequest = {
    entry: resolve(program.entry),
    mode: options.mode ?? 'all',
    maxCases: ctx.config.maxStates,
    targets: program.properties.map((p) => ({
      name: p.name,
      params: p.params,
      witnesses:
        options.witnesses?.[p.name] ??
        ((!options.mode || options.mode === 'all') && !options.skipAutomatic?.includes(p.name)
          ? duplicateIdWitness(p)
          : []),
    })),
  };
  let results: ReplayResult[], version: string;
  try {
    for (const [file, source] of Object.entries(program.sources)) {
      if (readFileSync(file, 'utf8') !== source) throw new Error(`Source changed since collection: ${file}`);
    }
    const python = program.language === 'python';
    const runtimeRoot = fileURLToPath(new URL('../../', import.meta.url));
    const command = python ? (process.env.VERYVERI_PYTHON ?? 'python3') : process.execPath;
    const argv = python
      ? ['-P', '-B', '-m', 'veryveri._worker']
      : [
          '--enable-source-maps',
          '--no-warnings',
          '--experimental-loader',
          new URL('../runtime/loader.js', import.meta.url).href,
          fileURLToPath(new URL('../runtime/worker.js', import.meta.url)),
        ];
    const env = { ...process.env };
    if (python) {
      if (!existsSync(resolve(runtimeRoot, 'veryveri/_worker.py')))
        throw new Error('Python host runtime is missing from the veryveri installation');
      env.PYTHONPATH = [runtimeRoot, env.PYTHONPATH].filter(Boolean).join(delimiter);
      // Ignore existing timestamp-based bytecode after same-size source mutations.
      env.PYTHONPYCACHEPREFIX = resolve(runtimeRoot, `.veryveri-bytecode-${process.pid}`);
    }
    const run = spawnSync(command, argv, {
      encoding: 'utf8',
      input: JSON.stringify(request),
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      timeout: Math.max(1, ctx.config.timeoutMs),
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (run.error || run.status !== 0)
      throw new Error(
        run.error?.message ??
          (run.stderr || `Host exited with ${run.signal ?? run.status}`).trim().slice(-2000),
      );
    if (!run.output[3]) throw new Error('Host did not produce a replay result');
    const report = JSON.parse(run.output[3]);
    results = report.results;
    version = report.version;
  } catch (error) {
    version = 'unavailable';
    results = program.properties.map((p) => ({
      name: p.name,
      mode: request.mode === 'all' ? 'replay' : request.mode,
      batches: [],
      incomplete: String(error),
    }));
  }
  return results.flatMap((result) => evidence(program, ctx, result, version));
}
