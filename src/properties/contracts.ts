import { resolve } from 'node:path';
import type { Evidence, Fn, Loc, RunContext, SourceIR } from '../ir.js';
import { backendProgram } from './index.js';
import type { NativeProperty, PropertyProgram } from './ir.js';
import { analyzeLean } from './lean/index.js';

function site(symbol: string, loc: Loc): string {
  return JSON.stringify([symbol, resolve(loc.file), loc.line, loc.column]);
}

/** A return contract observes one call. A sibling ensure is never a premise. */
function returnGoals(fn: Fn, pending: Map<string, Evidence>): NativeProperty[] {
  if (fn.unsafe || fn.params.some(p => p.name === 'result')) return [];
  const requirements = fn.clauses.filter(c => c.kind === 'require');
  return fn.clauses.filter(c => c.kind === 'ensure' && !c.reject && pending.has(site(fn.symbol, c.loc)))
    .map(clause => ({
      name: fn.symbol, loc: clause.loc, params: fn.params, steps: [
        ...requirements.map(c => ({kind: 'require' as const, expr: c.expr, loc: c.loc})),
        {kind: 'let', target: 'result', loc: fn.loc, expr: {
          op: 'call', value: fn.symbol, loc: fn.loc,
          args: fn.params.map(p => ({op: 'var', value: p.name, args: [], loc: fn.loc})),
        }},
        {kind: 'ensure', expr: clause.expr, loc: clause.loc},
      ],
    }));
}

// SourceIR uses invocation-relative paths. Pin the sliced program for `replay --current`
// without changing the source report or the resolved symbols used by call expressions.
function pin(program: PropertyProgram, ctx: RunContext): PropertyProgram {
  const pinned: PropertyProgram = JSON.parse(JSON.stringify(program, (_key, value) =>
    value && typeof value.file === 'string' && typeof value.endColumn === 'number'
      ? {...value, file: resolve(value.file)} : value));
  pinned.entry = resolve(program.entry);
  // Type-only inputs may affect inferred signatures without contributing a called function.
  for (const [file, text] of ctx.sources) {
    if ((program.language === 'python') === /\.pyi?$/.test(file)) pinned.sources[resolve(file)] = text;
  }
  return pinned;
}

export async function checkReturnContracts(modules: SourceIR[], rows: Evidence[], ctx: RunContext): Promise<Evidence[]> {
  const pending = new Map(rows.filter(r => r.judgment === 'normal_postcondition' && r.policy_result === 'unknown')
    .map(row => [site(row.symbol, row.source_origin), row]));
  if (!pending.size) return rows;
  const paths = new Map(modules.map(module => [resolve(module.file), module.file]));
  const reportLoc = (loc: Loc) => ({...loc, file: paths.get(loc.file) ?? loc.file});
  const replacements = new Map<Evidence, Evidence>();
  const functions = modules.flatMap(module => module.functions);
  const diagnostics = modules.flatMap(module => module.diagnostics.flatMap(d => {
    const owners = module.functions.filter(fn => {
      const start = Math.min(fn.loc.line, ...fn.clauses.map(c => c.loc.line));
      return d.loc.line >= start && d.loc.line <= fn.loc.endLine;
    });
    // A module diagnostic without a function location can affect any call into that module.
    return (owners.length ? owners : module.functions).map(fn => ({...d, callee: fn.symbol}));
  }));
  const symbols = new Set<string>();
  for (const fn of functions) {
    if (symbols.has(fn.symbol)) diagnostics.push({callee: fn.symbol, loc: fn.loc, message: `Ambiguous function ${fn.symbol}`});
    symbols.add(fn.symbol);
  }
  for (const module of modules) {
    const properties = module.functions.flatMap(fn => returnGoals(fn, pending));
    if (!properties.length) continue;
    const result: Evidence[] = [];
    const language = module.functions[0].language;
    const program = backendProgram({version: 1, language, entry: module.file, sources: {},
      functions: functions.filter(fn => fn.language === language), properties, diagnostics}, result);
    if (program) result.push(...await analyzeLean(pin(program, ctx), ctx));
    for (const row of result) {
      const original = pending.get(site(row.symbol, row.source_origin));
      if (!original) throw Error(`Unexpected return contract ${row.symbol}`);
      replacements.set(original, {...row, judgment: original.judgment, predicate: original.predicate,
        source_origin: original.source_origin, source_map: row.source_map.map(reportLoc),
        observation_events: ['return'], target_level: original.target_level, max_downgrade: original.max_downgrade});
    }
  }
  return rows.map(row => replacements.get(row) ?? row);
}
