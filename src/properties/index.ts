import { testEntries } from './discovery.js';
import { makeEvidence } from '../evidence/index.js';
import type { Evidence, Fn, Loc, RunContext } from '../ir.js';
import { digest } from '../report.js';
import { checkDagInduction } from './dag/index.js';
import { analyzeHost } from './host.js';
import { assertionGoals, type PropertyProgram } from './ir.js';
import { analyzeLean } from './lean/index.js';
import { collectPython } from './python.js';
import { analyzeScheduler } from './scheduler/index.js';
import { analyzeTemporal } from './temporal/index.js';
import { collectTypescript } from './typescript.js';
import { analyzeZ3 } from './z3.js';

export type TestMode = 'all' | 'examples' | 'finite' | 'symbolic';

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

/** Only source-resolved definitions from the same host language can participate in a proof. */
function link(programs: PropertyProgram[]): PropertyProgram {
  const functions = new Map<string, Fn>();
  for (const p of programs) for (const fn of p.functions) {
    const prior = functions.get(fn.symbol);
    if (prior && JSON.stringify(prior) !== JSON.stringify(fn)) throw Error(`Conflicting definitions for ${fn.symbol}`);
    functions.set(fn.symbol, fn);
  }
  return {...programs[0], functions: [...functions.values()],
    properties: programs.flatMap(p => p.properties), sources: Object.assign({}, ...programs.map(p => p.sources)),
  };
}

function atAssertion(row: Evidence, name: string, loc: Loc): boolean {
  return row.symbol === name && row.source_origin.file === loc.file && row.source_origin.line === loc.line &&
    row.source_origin.column === loc.column;
}

/** Analyze registered tests, retaining separate records for concrete, finite and symbolic observations. */
export async function analyzeTests(files: string[], mode: TestMode, ctx: RunContext, explicit: string[] = []) {
  const programs: PropertyProgram[] = [];
  const rows: Evidence[] = [];
  const diagnostics: PropertyProgram['diagnostics'] = [];
  const models: { entry: string; claims: string[]; artifacts: string[] }[] = [];
  const symbolic = mode === 'all' || mode === 'symbolic';
  for (const file of testEntries(files, explicit)) {
    const program = file.endsWith('.py') ? collectPython(file) : collectTypescript(file);
    let model: Evidence[] | null = null;
    if (symbolic) model = await analyzeScheduler(file, ctx) ?? await analyzeTemporal(file, ctx);
    if (model) {
      rows.push(...model);
      models.push({entry: file, claims: model.map(row => row.claim_id),
        artifacts: [...new Set(model.flatMap(row => row.backend_artifact ? [row.backend_artifact] : []))]});
    }
    if (!program.properties.length && !program.diagnostics.length && !model) continue;
    pinProgram(program, ctx);
    programs.push(program);
    if (!program.properties.length && model?.length) continue;
    diagnostics.push(...program.diagnostics);
    if (!program.properties.length && program.diagnostics.length) {
      rows.push(missing(program.entry, program.diagnostics[0].loc, 'Test collection incomplete', 'collection', program.diagnostics));
    }
  }
  if (symbolic) {
    for (const language of ['typescript', 'python'] as const) {
      const valid = programs.filter(p => p.language === language && !p.diagnostics.length && p.properties.length);
      if (!valid.length) continue;
      const linked = link(valid);
      rows.push(...await analyzeLean(linked, ctx), ...await analyzeZ3(linked, ctx));
    }
    const dagCandidates = programs.filter(p => p.language === 'typescript' && p.properties.length &&
      p.functions.some(fn => fn.name === 'finalizeEvidence'));
    if (dagCandidates.length) rows.push(...await checkDagInduction(link(dagCandidates), ctx));
  }
  for (const p of programs) {
    for (const property of p.properties) {
      const goals = assertionGoals(property);
      if (symbolic) for (const goal of goals) {
        if (!rows.some(r => atAssertion(r, property.name, goal.loc))) {
          const unsupported = goal.prefix.flatMap(step => step.kind === 'unsupported' ? [{loc: step.loc, message: step.reason}] : []);
          rows.push(missing(property.name, goal.loc, 'No symbolic derivation for this assertion', 'symbolic_goal', [...p.diagnostics, ...unsupported]));
        }
      }
      if (!goals.length) rows.push(missing(property.name, property.loc, 'No statically collected ensure site', 'collection', p.diagnostics));
    }
    if (mode !== 'symbolic' && p.properties.length) {
      const skipAutomatic = p.properties.filter(prop => {
        const goals = assertionGoals(prop);
        return goals.length && goals.every(goal => {
          const observed = rows.filter(row => atAssertion(row, prop.name, goal.loc));
          return observed.length && observed.every(row => row.own_level === 'proved' && !row.coverage_gaps.length);
        });
      }).map(prop => prop.name);
      const host = await analyzeHost(p, ctx, {mode, skipAutomatic});
      rows.push(...host);
      if (mode !== 'all') for (const prop of p.properties) {
        if (!host.some(r => r.symbol === prop.name)) rows.push(missing(prop.name, prop.loc, `No ${mode} inputs were executed`, 'host_domain'));
      }
    }
  }
  if (!rows.length && !diagnostics.length) throw Error(`No registered VeryVeri tests for mode '${mode}'`);
  const ir = {
    format: 'veryveri.tests', version: 1,
    programs: programs.map(p => ({...p, sources: Object.fromEntries(Object.entries(p.sources).map(([name, text]) => [name, digest(text)])),
      goals: p.properties.flatMap(assertionGoals)})),
    models,
  };
  return { rows, diagnostics, ir };
}
