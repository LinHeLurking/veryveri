import { testEntries } from './discovery.js';
import { makeEvidence } from '../evidence/index.js';
import type { Evidence, Expr, Fn, Loc, RunContext, Stmt } from '../ir.js';
import { digest } from '../report.js';
import { assertionGoals, type NativeProperty, type PropertyProgram } from './ir.js';
import { analyzeLean } from './lean/index.js';
import { collectPython } from './python.js';
import { collectScheduler } from './scheduler/collect.js';
import { analyzeScheduler } from './scheduler/index.js';
import { analyzeTemporal, collectTemporal } from './temporal/index.js';
import { collectTypescript } from './typescript.js';
import { unsafePropertyEvidence } from './unsafe.js';

function pinProgram(program: PropertyProgram, ctx: RunContext) {
  if (program.version !== 1) throw Error(`Unsupported native property IR version ${program.version}`);
  const versions = new Map<string, string>();
  for (const [file, text] of Object.entries(program.sources)) {
    if (ctx.sources.has(file) && ctx.sources.get(file) !== text) throw Error(`Source changed during collection: ${file}`);
    ctx.sources.set(file, text);
    versions.set(file, digest(text));
  }
  function stamp(node: unknown): void {
    if (!node || typeof node !== 'object') return;
    if ('endColumn' in node && 'file' in node && typeof node.file === 'string') {
      const version = versions.get(node.file);
      if (!version) throw Error(`Source location has no archived source: ${node.file}`);
      Object.assign(node, {version});
    } else Object.values(node).forEach(stamp);
  }
  stamp(program.externalModules);
  stamp(program.functions);
  stamp(program.properties);
  stamp(program.diagnostics);
}

function missing(name: string, loc: Loc, reason: string, kind: string, gaps: { message: string; loc: Loc }[] = []) {
  return makeEvidence({symbol: name, source_origin: loc, judgment: kind, predicate: reason,
    stop_reason: reason, coverage_gaps: [reason, ...gaps.map(g => g.message)],
    coverage_trace: gaps.map(g => ({symbol: name, loc: g.loc, reason: g.message})),
  });
}

type Diagnostic = PropertyProgram['diagnostics'][number];

/** Build a backend view of the fully translated assertion prefixes. Preserve the collected IR for reporting. */
export function backendProgram(program: PropertyProgram, rows: Evidence[]): PropertyProgram | undefined {
  const definitions = new Map(program.functions.map(fn => [fn.symbol, fn]));
  const required = new Set<Fn>();
  const properties: NativeProperty[] = [];
  for (const property of program.properties) {
    const blockers = new Map<string, Diagnostic>();
    const visited = new Set<string>();
    const pending: Fn[] = [];
    function block({message, loc}: Diagnostic) {
      blockers.set(JSON.stringify([loc.file, loc.line, loc.column, loc.endLine, loc.endColumn, message]), {message, loc});
    }
    for (const diagnostic of program.diagnostics) {
      if (diagnostic.callee === undefined && (diagnostic.property === undefined || diagnostic.property === property.name)) block(diagnostic);
    }
    function expression(expr: Expr) {
      if (expr.op === 'unsupported') block({message: String(expr.value), loc: expr.loc});
      expr.args.forEach(expression);
      if (expr.op !== 'call') return;
      const symbol = String(expr.value);
      if (visited.has(symbol)) return;
      visited.add(symbol);
      const fn = definitions.get(symbol);
      if (!fn) {
        block({message: `Unresolved source call ${symbol}`, loc: expr.loc});
        return;
      }
      for (const diagnostic of program.diagnostics) if (diagnostic.callee === symbol) block(diagnostic);
      pending.push(fn);
      if (fn.effect === 'external') return; // Only an applicable unsafe contract can supply call semantics.
      statements(fn.body);
      if (fn.effect !== 'pure') block({message: `Unresolved effects in ${fn.name}`, loc: fn.loc});
    }
    function statements(body: Stmt[]) {
      for (const s of body) {
        if (s.kind === 'unsupported') block({message: s.reason ?? 'Unsupported production statement', loc: s.loc});
        if (s.expr) expression(s.expr);
        for (const branch of [s.body, s.otherwise, s.final, ...(s.handlers ?? []).map(h => h.body)]) if (branch) statements(branch);
      }
    }
    let end = 0;
    let hasGoal = false;
    for (const [index, step] of property.steps.entries()) {
      if (step.kind === 'unsupported') block({message: step.reason, loc: step.loc});
      else expression(step.expr);
      if (step.kind !== 'ensure') continue;
      hasGoal = true;
      if (blockers.size) {
        rows.push(missing(property.name, step.loc, 'Translation blocked for this assertion', 'symbolic_goal', [...blockers.values()]));
      } else {
        end = index + 1;
        for (const fn of pending) required.add(fn);
        pending.length = 0;
      }
    }
    if (!hasGoal) rows.push(missing(property.name, property.loc, 'No statically collected ensure site', 'collection', [...blockers.values()]));
    if (end) properties.push({...property, steps: property.steps.slice(0, end)});
  }
  if (properties.length) return {...program, properties, functions: program.functions.filter(fn => required.has(fn)), diagnostics: []};
}

/** Only source-resolved definitions from the same host language can participate in a proof. */
function link(programs: PropertyProgram[]): PropertyProgram {
  const functions = new Map<string, Fn>();
  for (const p of programs) for (const fn of p.functions) {
    const prior = functions.get(fn.symbol);
    if (prior && JSON.stringify(prior) !== JSON.stringify(fn)) throw Error(`Conflicting definitions for ${fn.symbol}`);
    functions.set(fn.symbol, fn);
  }
  const externalModules = programs.flatMap(p => p.externalModules ?? []);
  return {...programs[0], functions: [...functions.values()], ...(externalModules.length && {externalModules}),
    properties: programs.flatMap(p => p.properties), sources: Object.assign({}, ...programs.map(p => p.sources)),
  };
}

function atAssertion(row: Evidence, name: string, loc: Loc): boolean {
  return row.symbol === name && row.source_origin.file === loc.file && row.source_origin.line === loc.line &&
    row.source_origin.column === loc.column;
}

/** Resolve source declarations to property and model IR before starting any backend. */
export function collectTests(files: string[], ctx: RunContext, explicit: string[] = []) {
  return testEntries(files, explicit).map(file => {
    const program = file.endsWith('.py') ? collectPython(file) : collectTypescript(file);
    const scheduler = collectScheduler(file, ctx);
    const temporal = scheduler ? null : collectTemporal(file, ctx);
    pinProgram(program, ctx);
    return {file, program, scheduler, temporal};
  });
}

export async function analyzeTests(entries: ReturnType<typeof collectTests>, ctx: RunContext) {
  const programs: PropertyProgram[] = [];
  const rows: Evidence[] = [];
  const diagnostics: PropertyProgram['diagnostics'] = [];
  const models: { entry: string; claims: string[]; artifacts: string[] }[] = [];
  for (const {file, program, scheduler, temporal} of entries) {
    const model = scheduler ? await analyzeScheduler(scheduler, ctx) : temporal ? await analyzeTemporal(temporal, ctx) : null;
    if (model) {
      rows.push(...model);
      models.push({entry: file, claims: model.map(row => row.claim_id),
        artifacts: [...new Set(model.flatMap(row => row.backend_artifact ? [row.backend_artifact] : []))]});
    }
    if (!program.properties.length && !program.diagnostics.length && !model) continue;
    programs.push(program);
    if (!program.properties.length && model?.length) continue;
    diagnostics.push(...program.diagnostics);
    if (!program.properties.length && program.diagnostics.length) {
      rows.push(missing(program.entry, program.diagnostics[0].loc, 'Test collection incomplete', 'collection', program.diagnostics));
    }
  }
  for (const language of ['typescript', 'python'] as const) {
    const valid = programs.filter(p => p.language === language).flatMap(p => {
      return backendProgram(p, rows) ?? [];
    });
    if (!valid.length) continue;
    const linked = link(valid);
    for (const property of linked.properties) {
      if (property.unsafe) for (const goal of assertionGoals(property)) rows.push(unsafePropertyEvidence(linked, property, goal));
    }
    rows.push(...await analyzeLean(linked, ctx));
  }
  for (const p of programs) {
    for (const property of p.properties) for (const goal of assertionGoals(property)) {
      if (!rows.some(r => atAssertion(r, property.name, goal.loc))) {
        rows.push(missing(property.name, goal.loc, 'No symbolic backend accepts this assertion', 'symbolic_goal'));
      }
    }
  }
  if (!programs.length) throw Error('No registered VeryVeri tests');
  // Imported interfaces describe calls after initialization. A normal-return proof cannot establish that the import succeeds.
  for (const p of programs) {
    if (!p.externalModules?.length) continue;
    const imports = p.externalModules.map(({declaration, loc}) =>
      `After successful initialization of ${declaration} imported at ${loc.file}:${loc.line}:${loc.column}, with the declared bindings`);
    for (const row of rows) if (row.source_origin.file === p.entry) row.assumptions.push(...imports);
  }
  const ir = {
    format: 'veryveri.tests', version: 1,
    programs: programs.map(p => ({...p, sources: Object.fromEntries(Object.entries(p.sources).map(([name, text]) => [name, digest(text)])),
      goals: p.properties.flatMap(assertionGoals)})),
    models,
  };
  return { rows, diagnostics, ir };
}
