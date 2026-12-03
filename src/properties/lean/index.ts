import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { makeEvidence } from '../../evidence/index.js';
import type { Evidence, Loc, RunContext } from '../../ir.js';
import { digest } from '../../report.js';
import { assertionGoals, type AssertionGoal, type PropertyProgram } from '../ir.js';
import { unsafePropertyEvidence } from '../unsafe.js';
import { LeanModel, type Generated, type GoalModel, type Summary, type UnsafeBinding, type UnsafePremise } from './model.js';
import { prelude } from './prelude.js';
import { allowedAxioms, checkLeanSource, leanInput, toolchain, type LeanResult } from './runner.js';

const format = 'veryveri.lean-replay';
const version = 1;
const collectionArchiveScope = (language: PropertyProgram['language']) => language === 'typescript'
  ? 'All finite dense ordinary arrays of inert records with own data fields, exact UTF-16 key equality and pristine Array, Map and Set built-ins'
  : 'All finite ordinary lists of inert records with present data fields, exact Python string equality and pristine list, dict and set built-ins';
const nativeScope = (language: PropertyProgram['language']) => language === 'typescript'
  ? 'Declared input types with exact bigint, Boolean and UTF-16 string values, inert records with own data fields, and finite dense ordinary arrays with pristine built-ins'
  : 'Declared input types with exact integers, booleans and strings, inert records with present data fields, and finite ordinary lists with pristine built-ins';
const hash = (value: unknown) => digest(JSON.stringify(value));
const fail = (reason: string): LeanResult => ({ ok: false, version: '', output: '', axioms: [], reason });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function inputs(program: PropertyProgram, scope: string) {
  return {
    program_sha256: hash(program),
    source_sha256: Object.fromEntries(Object.entries(program.sources).map(([file, text]) => [file, digest(text)])),
    functions_sha256: hash(program.functions), properties_sha256: hash(program.properties),
    prelude_sha256: digest(prelude), toolchain, allowed_axioms: allowedAxioms, scope,
  };
}

function snippet(loc: Loc, text: string): string {
  const lines = text.split(/\r?\n/).slice(loc.line - 1, loc.endLine);
  if (!lines.length) return '';
  lines[lines.length - 1] = lines.at(-1)!.slice(0, loc.endColumn - 1);
  lines[0] = lines[0].slice(loc.column - 1);
  return lines.join('\n');
}

function prepare(program: PropertyProgram, replayCollectionArchive = false) {
  if (program.version !== 1 || !['typescript', 'python'].includes(program.language) || program.diagnostics.length)
    throw Error('Unresolved diagnostics or unsupported native IR');
  const compiler = new LeanModel(program);
  const pin = inputs(program, replayCollectionArchive ? collectionArchiveScope(program.language) : nativeScope(program.language));
  const sites = program.properties.flatMap(property => assertionGoals(property).map(goal => ({ property, goal })));
  const goals = sites.map(site => site.goal);
  const unsafePremises: UnsafePremise[] = [];
  const models = new Map<number, GoalModel>();
  const errors = new Map<number, string>();
  goals.forEach((g, index) => {
    // Historical archives built their shared Lean declaration table from collection goals alone.
    if (replayCollectionArchive && !g.binders.some(b => b.type.kind === 'Seq' && b.type.items.some(item => item.kind === 'Record'))) return;
    try {
      const model = compiler.model(g);
      for (const loc of model.locations) {
        const sha = pin.source_sha256[loc.file];
        if (!sha || (loc.version !== undefined && loc.version !== sha)) throw Error('Source map digest mismatch');
      }
      const { property } = sites[index];
      if (property.unsafe === true) {
        const declaration = unsafePropertyEvidence(program, property, g);
        if (declaration.policy_result === 'unsafe') unsafePremises.push({ model, index, claim: declaration.claim_id });
      } else models.set(index, model);
    } catch (err) {
      if (sites[index].property.unsafe !== true) errors.set(index, message(err));
    }
  });
  return { compiler, pin, goals, models, errors, unsafePremises };
}

interface Proof {
  index: number;
  generated: Generated;
  row: Evidence;
  result: LeanResult;
  source: string;
  schedule: number[];
}

function buildRow(program: PropertyProgram, goal: AssertionGoal, pin: ReturnType<typeof inputs>, model?: GoalModel, generated?: Generated) {
  const locs = new Map((model?.locations ?? [goal.loc]).map(loc => [JSON.stringify(loc), loc]));
  const row = makeEvidence({
    symbol: goal.property, source_origin: goal.loc, source_map: [...locs.values()], judgment: 'lean_property',
    predicate: snippet(goal.loc, program.sources[goal.loc.file] ?? '') || `ensure at step ${goal.assertion}`,
    observation_events: [`ensure at property step ${goal.assertion}`], scope: pin.scope,
    applicability: pin.scope, assumptions: [pin.scope],
    path_condition: model?.requires.length ? goal.prefix.filter(s => s.kind === 'require' || s.kind === 'ensure').map(s => snippet(s.loc, program.sources[s.loc.file])).join(' && ') : 'true',
    dependencies: [...new Set(generated?.applications.map(a => a.claim) ?? [])],
    dependency_scopes: Object.fromEntries((generated?.applications ?? []).map(a => [a.claim, {
      covered: true, required: `At ${a.loc.file}:${a.loc.line}:${a.loc.column}, ${a.theorem} applied to (${a.arguments.join(', ')})`,
      provided: pin.scope,
    }])),
  });
  for (const use of generated?.unsafeUses ?? []) {
    row.dependencies.push(use.claim);
    row.applicability += `; conditional on unsafe declaration at ${use.loc.file}:${use.loc.line}:${use.loc.column}`;
    row.dependency_scopes![use.claim] = { covered: true, required: use.proposition, provided: 'Pointwise at the same declared inputs with the recorded guards' };
  }
  // A consumer cannot be attached to a same-named claim from another translation or source snapshot.
  row.claim_id = `claim-${hash([format, version, row.claim_id, pin, generated?.statement, row.dependencies]).slice(0, 24)}`;
  return row;
}

/** Each proved dependency contributes its checked declaration and proof body to the new kernel invocation. */
async function prove(program: PropertyProgram, state: ReturnType<typeof prepare>, index: number, checked: Map<number, Proof>, timeoutMs: number, bindings: UnsafeBinding[] = []): Promise<Proof> {
  const model = state.models.get(index);
  if (!model) throw Error(`Unsupported goal ${index}`);
  const summaries: Summary[] = [];
  for (const [i, p] of checked) {
    const target = state.models.get(i)?.summary;
    if (target && p.result.ok && !p.generated.unsafeUses.length) summaries.push({ target, index: i, theorem: p.generated.theorem, id: p.row.claim_id });
  }
  const generated = state.compiler.generate(model, index, bindings.length ? [] : summaries, bindings);
  const schedule = [...new Set(generated.applications.flatMap(a => checked.get(a.index)!.schedule).concat(index))];
  const sections = schedule.map(i => i === index ? generated : checked.get(i)!.generated);
  const declarations = new Map(sections.flatMap(g => [...g.declarations]));
  const source = [prelude, ...declarations.values(), ...sections.map(g => g.statement)].join('\n\n') + '\n';
  const result = await checkLeanSource(source, generated.theorem, timeoutMs);
  const row = buildRow(program, model.goal, state.pin, model, generated);
  if (result.ok) {
    row.own_level = row.effective_level = 'proved';
    row.policy_result = 'satisfied';
    row.completion = true;
  } else {
    row.coverage_gaps = [result.reason];
    row.dependencies = [];
    row.dependency_scopes = {};
  }
  row.tool_versions = { lean: result.version, elan_toolchain: toolchain };
  row.stop_reason = result.reason;
  return { index, generated, row, result, source, schedule };
}

function manifest(program: PropertyProgram, pin: ReturnType<typeof inputs>, p: Proof) {
  return {
    format, version, program, inputs: pin, goal: p.index, schedule: p.schedule,
    theorem: p.generated.theorem, theorem_statement: p.generated.statement,
    ...(p.generated.unsafeUses.length === 1 ? { unsafe_premise: p.generated.unsafeUses[0] } : {}),
    ...(p.generated.unsafeUses.length > 1 ? { unsafe_premises: p.generated.unsafeUses } : {}),
    calls: p.generated.applications, source: leanInput(p.source, p.generated.theorem),
    source_sha256: digest(leanInput(p.source, p.generated.theorem)), result: p.result,
    checker: ['elan', 'run', toolchain, 'lean', '--stdin'],
    replay: ['veryveri', 'replay', '<archive.json>'],
  };
}

function matchingPremises(state: ReturnType<typeof prepare>, index: number): UnsafeBinding[] {
  const model = state.models.get(index)!;
  return state.unsafePremises.flatMap(source => {
    const guards = state.compiler.matchUnsafe(model, source);
    return guards ? [{source, guards}] : [];
  });
}

async function tryPremises(unconditional: Proof, matches: UnsafeBinding[], check: (bindings: UnsafeBinding[]) => Promise<Proof>): Promise<Proof> {
  for (const binding of matches) {
    const single = await check([binding]);
    if (single.result.ok) return single;
  }
  if (matches.length < 2) return unconditional;
  let used = matches;
  let proof = await check(used);
  if (!proof.result.ok) return unconditional;
  // Remove a dependency only when the kernel verifies the smaller theorem.
  for (const candidate of matches) {
    if (used.length === 2) break; // Every singleton has already failed.
    const reduced = used.filter(entry => entry !== candidate);
    const attempt = await check(reduced);
    if (attempt.result.ok) { used = reduced; proof = attempt; }
  }
  return proof;
}

export async function analyzeLean(program: PropertyProgram, ctx: RunContext): Promise<Evidence[]> {
  if (program.version !== 1 || program.diagnostics.length) return [];
  for (const [file, text] of Object.entries(program.sources)) {
    if (ctx.sources.has(file) && ctx.sources.get(file) !== text) throw Error(`Lean input source changed: ${file}`);
  }
  const state = prepare(program);
  const rows = new Map<number, Evidence>();
  const checked = new Map<number, Proof>();
  const pending = [...state.models.keys()];
  const unknown = (i: number, reason: string) => {
    const row = buildRow(program, state.goals[i], state.pin, state.models.get(i));
    row.coverage_gaps = [reason]; row.stop_reason = reason;
    rows.set(i, row);
  };
  state.errors.forEach((reason, i) => unknown(i, reason));
  while (pending.length) {
    // Order by potential use of a universally quantified equation at a resolved call site.
    const available = pending.findIndex(i => !pending.some(j => i !== j && state.models.get(j)!.summary &&
      state.models.get(i)!.symbols.includes(state.models.get(j)!.summary!)));
    const [index] = pending.splice(Math.max(0, available), 1);
    try {
      let p = await prove(program, state, index, checked, ctx.config.timeoutMs);
      if (!p.result.ok && state.unsafePremises.length) {
        const matches = matchingPremises(state, index);
        const inlined = (bindings: UnsafeBinding[]) => prove(program, state, index, new Map(), ctx.config.timeoutMs, bindings);
        if (matches.length && p.generated.applications.length) p = await inlined([]);
        if (!p.result.ok && matches.length) p = await tryPremises(p, matches, inlined);
      }
      const doc = manifest(program, state.pin, p);
      p.row.backend_artifact = ctx.artifact('Proof.lean', doc.source);
      p.row.backend_result_artifact = ctx.artifact('lean-replay.json', JSON.stringify(doc));
      rows.set(index, p.row);
      if (p.result.ok) checked.set(index, p);
    } catch (error) { unknown(index, message(error)); }
  }
  return [...rows].sort(([a], [b]) => a - b).map(([,row]) => row);
}

/** Replay from an isolated archive, optionally rebinding every source, goal and transitive definition to a current program. */
export async function replayLeanArchive(path: string, current?: PropertyProgram, timeoutMs = 30_000, checkCurrentSources = false): Promise<LeanResult> {
  try {
    const archive = JSON.parse(readFileSync(path, 'utf8')) as ReturnType<typeof manifest>;
    if (archive.format !== format || archive.version !== version) return fail('Unsupported Lean replay archive version');
    const program = current ?? archive.program;
    const legacy = archive.inputs.scope === collectionArchiveScope(program.language);
    const state = prepare(program, legacy);
    if (hash(inputs(archive.program, state.pin.scope)) !== hash(archive.inputs) || hash(state.pin) !== hash(archive.inputs))
      return fail('Lean replay input digest mismatch');
    if (checkCurrentSources) {
      for (const [file, sha] of Object.entries(state.pin.source_sha256)) {
        if (!isAbsolute(file) || !statSync(file).isFile()) return fail(`Invalid current source file: ${file}`);
        if (digest(readFileSync(file, 'utf8')) !== sha) return fail(`Current source digest mismatch: ${file}`);
      }
    }
    if (digest(archive.source) !== archive.source_sha256) return fail('Archived Lean text digest mismatch');
    if (!Array.isArray(archive.schedule) || !archive.schedule.length || archive.schedule.at(-1) !== archive.goal ||
        archive.schedule.length > state.models.size || new Set(archive.schedule).size !== archive.schedule.length)
      return fail('Invalid theorem dependency order');
    const checked = new Map<number, Proof>();
    for (const i of archive.schedule) {
      let p: Proof;
      if (i === archive.goal && (archive.unsafe_premise !== undefined || archive.unsafe_premises !== undefined)) {
        const { unsafe_premise: single, unsafe_premises: multiple } = archive;
        if (multiple !== undefined && (single !== undefined || !Array.isArray(multiple) || multiple.length < 2 || multiple.length > state.unsafePremises.length))
          return fail('Invalid Lean unsafe premise list');
        const matches = matchingPremises(state, i);
        const expected = new Map(matches.map(binding => [binding.source.index, binding.source.claim]));
        let previous = -1;
        for (const use of multiple ?? [single!]) {
          if (use.index <= previous || !expected.has(use.index) || expected.get(use.index) !== use.claim) return fail('Invalid Lean unsafe premise binding');
          previous = use.index;
        }
        const inlined = (bindings: UnsafeBinding[]) => prove(program, state, i, new Map(), timeoutMs, bindings);
        const unconditional = await inlined([]);
        if (unconditional.result.ok) return fail('Unneeded unsafe premise on an independently proved goal');
        p = await tryPremises(unconditional, matches, inlined);
      } else p = await prove(program, state, i, checked, timeoutMs);
      if (!p.result.ok) return p.result;
      checked.set(i, p);
      if (i === archive.goal) {
        const regenerated = manifest(program, state.pin, p);
        if (hash(regenerated) !== hash(archive)) return fail('Replay differs from the recorded source, scope, bindings, theorem, axiom dependencies or checker result');
        return p.result;
      }
    }
    return fail('Missing final goal');
  } catch (error) { return fail(message(error)); }
}
