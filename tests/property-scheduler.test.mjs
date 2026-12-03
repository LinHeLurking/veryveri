import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { defaults } from '../dist/config.js';
import { collectScheduler } from '../dist/properties/scheduler/collect.js';
import { analyzeScheduler } from '../dist/properties/scheduler/index.js';
import { digest } from '../dist/report.js';

const spec = resolve('examples/properties/session/session.verify.ts');
const production = resolve('examples/properties/session/z3-session.ts');
const original = readFileSync(production, 'utf8');
const declarations = readFileSync(spec, 'utf8');
async function check(source = original, model = declarations, options = {}) {
  const sources = new Map([[spec, model], [production, source]]), files = new Map();
  const ir = collectScheduler(spec, {sources});
  const rows = ir && await analyzeScheduler(JSON.parse(JSON.stringify(ir)), { config: {...defaults, ...options},
    artifact(name, contents) {
      const ref = `${digest(contents)}/${name}`;
      files.set(ref, contents);
      return ref;
    } });
  return { rows, files, artifact: rows && JSON.parse(files.get(rows[0].backend_artifact)), sources };
}
function mutation(old, changed) {
  assert.equal(original.split(old).length, 2, 'mutation must change exactly one site in the current source');
  return original.replace(old, changed);
}

const chain = 'this.queue.then(() => this.request(query, timeout))';
const events = trace => trace.flatMap(step => step.events.map(e => `${e.call} ${e.action}`));

test('serial use of one real session permits overlapping submissions and completes both requests', async () => {
  const { rows: [reach, invariant], artifact, sources, files } = await check();
  assert.equal(reach.own_level, 'bounded_proved');
  assert.equal(invariant.own_level, 'bounded_proved');
  assert.equal(invariant.policy_result, 'satisfied');
  assert.equal(artifact.fragment.receiver, 'queue');
  assert.equal(artifact.fragment.publishTail, true);
  const { graph, tlc } = artifact;
  assert.deepEqual([reach.judgment, invariant.judgment], ['Reachability', 'Invariant']);
  assert.deepEqual([tlc.reachability.status, tlc.invariant.status], ['witness', 'holds']);
  assert.deepEqual([tlc.reachability.exit_code, tlc.invariant.exit_code], [12, 0]);
  assert.equal(invariant.tool_versions.TLC, tlc.invariant.version);
  assert.ok(reach.tool_versions.TLC && invariant.tool_versions.TLC);
  assert.match(files.get(tlc.reachability.configuration), /INVARIANT NoOverlappingSubmission/);
  assert.match(files.get(tlc.invariant.configuration), /INVARIANT SerialUse/);
  assert.match(files.get(tlc.reachability.output), /Invariant NoOverlappingSubmission is violated/);
  assert.match(files.get(tlc.invariant.output), /Model checking completed. No error has been found/);
  assert.equal(tlc.invariant.distinct, graph.edges.length + 1);
  const witness = tlc.reachability.steps.map(step => graph.edges[step - 1]);
  assert.equal(witness[0].from, graph.initial_state);
  assert.ok(witness.every((edge, i) => !i || edge.from === witness[i - 1].to));
  const submission = witness.at(-1);
  assert.equal(graph.nodes[submission.from].calls.A.phase, 'active');
  assert.equal(graph.nodes[submission.from].calls.B.phase, 'new');
  assert.ok(submission.events.some(e => e.action === 'submit run' && e.call === 'B'));
  assert.ok(graph.stats.complete && graph.stats.both_completed);
  assert.equal(graph.stats.states, graph.nodes.length);
  assert.equal(graph.stats.transitions, graph.edges.length);
  assert.ok(graph.edges.every(e => graph.nodes[e.from] && graph.nodes[e.to]));
  assert.ok(graph.nodes.every(s => Object.values(s.calls).filter(call => call.phase === 'active').length <= 1));
  const overlap = graph.overlap_witness.at(-1).after;
  assert.equal(overlap.calls.A.phase, 'active');
  assert.equal(overlap.calls.B.phase, 'queued');
  assert.equal(overlap.calls.B.predecessor, 'A');
  assert.ok(graph.nodes.some(s => s.calls.B.phase === 'queued' && s.calls.A.phase === 'queued'), 'same-stack submissions are feasible');
  assert.ok(graph.nodes.some(s => s.calls.A.phase === 'released' && s.calls.B.phase === 'new'), 'submission after completion is feasible');
  const actions = graph.edges.flatMap(e => e.events);
  for (const key of ['environment.delimitedReply', 'observe pending', 'this.request.end (clear pending)', 'queue-tail reaction settles'])
    assert.ok(actions.some(e => e.action === key));
  for (const loc of [...invariant.source_map, ...actions.map(e => e.source)]) {
    assert.equal(loc.version, digest(sources.get(loc.file)));
    assert.ok(loc.line >= 1 && loc.endLine >= loc.line);
  }
});

test('direct call starts B while A remains live; witness points at mutated call and pending install', async () => {
  const changed = mutation(chain, 'this.request(query, timeout)');
  const { rows: [reach, invariant], artifact } = await check(changed);
  assert.equal(reach.policy_result, 'satisfied');
  assert.equal(invariant.policy_result, 'violated');
  assert.equal(invariant.own_level, null);
  assert.equal(artifact.tlc.invariant.status, 'counterexample');
  assert.equal(artifact.tlc.invariant.exit_code, 12);
  const trace = invariant.counterexample;
  assert.deepEqual(trace, artifact.graph.serial_use_counterexample);
  const actions = events(trace);
  assert.ok(actions.indexOf('A this.request.start') >= 0 && actions.indexOf('A this.request.start') < actions.indexOf('B this.request.start'));
  assert.ok(!actions.includes('A this.request.end (clear pending)'));
  assert.equal(trace.at(-1).after.pending, 'B');
  assert.equal(trace.at(-1).after.calls.A.phase, 'active');
  const start = trace.at(-1).events.find(e => e.action === 'this.request.start').source;
  assert.equal(start.file, production);
  assert.equal(start.version, digest(changed));
  assert.equal(changed.split('\n')[start.line - 1].slice(start.column - 1, start.endColumn - 1), 'this.request(query, timeout)');
});

test('the CLI archives mutated source, lowered instructions, traces, and a failing exit status', t => {
  const root = mkdtempSync(join(tmpdir(), 'veryveri-session-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, 'session.verify.ts'), implementation = join(root, 'session.ts'), out = join(root, 'out');
  const changed = mutation(chain, 'this.request(query, timeout)');
  writeFileSync(entry, declarations.replace('./z3-session.js', './session.js'));
  writeFileSync(implementation, changed);
  const result = spawnSync(process.execPath, ['dist/cli.js', 'test', entry, '--mode', 'symbolic', '--out', out, '--json'], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  const read = ref => JSON.parse(readFileSync(join(out, ref), 'utf8'));
  const invariant = report.evidence.find(r => r.judgment === 'Invariant');
  assert.equal(invariant.policy_result, 'violated');
  const archive = read(invariant.backend_artifact);
  assert.deepEqual(read(report.ir_artifact).models[0].artifacts, [invariant.backend_artifact]);
  assert.ok(archive.fragment.instructions.run.some(i => i.op === 'call request' && i.source.version === digest(changed)));
  assert.deepEqual(archive.graph.serial_use_counterexample, invariant.counterexample);
  const {specification, configuration, output} = archive.tlc.invariant;
  for (const ref of [specification, configuration, output])
    assert.equal(report.artifacts[ref], digest(readFileSync(join(out, ref), 'utf8')));
  assert.match(readFileSync(join(out, specification), 'utf8'), /NoOverlappingSubmission ==/);
  assert.match(readFileSync(join(out, output), 'utf8'), /Invariant SerialUse is violated/);
  assert.equal(readFileSync(join(out, report.sources[implementation].artifact), 'utf8'), changed);
});

test('JS-only and shadowed session imports cannot certify a TypeScript sibling', async t => {
  const root = mkdtempSync(join(tmpdir(), 'veryveri-session-import-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, 'session.verify.ts');
  writeFileSync(entry, declarations.replace('./z3-session.js', './session.js'));
  writeFileSync(join(root, 'session.js'), 'export class Z3Session { run() {} }');
  for (const hasTypeScriptSibling of [false, true]) {
    if (hasTypeScriptSibling) writeFileSync(join(root, 'session.ts'), original);
    const ctx = { config: defaults, sources: new Map(), artifact: name => name };
    const ir = collectScheduler(entry, ctx);
    assert.equal(ir.fragment, null);
    assert.equal(ir.diagnostic.loc.version, digest(ctx.sources.get(entry)));
    const rows = await analyzeScheduler(ir, {config: ctx.config, artifact: ctx.artifact});
    assert.ok(rows.every(row => row.policy_result === 'unknown' && row.own_level === null));
    assert.match(rows[1].stop_reason, /runtime import/);
    assert.equal(rows[1].coverage_trace[0].loc.line, 2);
    assert.ok(!ctx.sources.has(join(root, 'session.ts')));
  }
});

test('a fresh fulfilled receiver and an omitted queue publication both break exclusion', async () => {
  const tail = '    this.queue = next.then(\n      () => {},\n      () => {},\n    );\n';
  for (const changed of [mutation(chain, chain.replace('this.queue', 'Promise.resolve()')), mutation(tail, '')]) {
    const { rows: [, invariant] } = await check(changed);
    assert.equal(invariant.policy_result, 'violated');
    assert.ok(events(invariant.counterexample).includes('B this.request.start'));
  }
});

test('missing source semantics and truncated exploration cannot produce a bounded proof', async () => {
  for (const [source, declaration, options, reason] of [
    [mutation('this.pending = undefined;', 'this.child = undefined;'), declarations, {}, /cleanup/],
    [mutation('resolve(reply);','return reply;'), declarations, {}, /resolution/],
    [mutation('if (r.stdout.endsWith(ending))','if (r.stdout.startsWith(ending))'), declarations, {}, /environment reply/],
    [mutation(chain, 'this.queue.then(() => { this.request(query, timeout); })'), declarations, {}, /adoption/],
    [mutation('private queue: Promise<void> = Promise.resolve()', 'private queue: Promise<void> = new Promise(() => {})'), declarations, {}, /initialization/],
    [original + '\nZ3Session.prototype.run = replacement;', declarations, {}, /module execution/],
    [original, declarations.replace("environment: 'delimitedReply',", ''), {}, /environment/],
    [original, declarations.replace('const run =', 'before(); const run ='), {}, /register/],
    [original, declarations.replace("import { v } from 'veryveri';", "before(); import { v } from 'veryveri';"), {}, /top-level effect/],
    [original, declarations, {maxStates: 1}, /state limit/],
    [original, declarations, {maxDepth: 1}, /depth limit/],
    [original, declarations, {timeoutMs: 0}, /timeout/],
  ]) {
    const {rows, artifact} = await check(source, declaration, options);
    assert.ok(rows.every(r => !r.completion && r.own_level === null && r.policy_result === 'unknown'));
    assert.match(rows[1].coverage_gaps.join(' '), reason);
    assert.match(artifact.diagnostic, reason);
    assert.equal(artifact.tlc, null);
  }
});

test('a truncated graph archives both observations and leaves both claims unknown', async () => {
  const changed = mutation(chain, 'this.request(query, timeout)');
  const { rows: [reach, invariant], artifact } = await check(changed, declarations, {maxDepth: 2});
  assert.ok(!artifact.graph.stats.complete && artifact.graph.overlap_witness);
  assert.equal(artifact.tlc, null);
  assert.deepEqual([reach.policy_result, invariant.policy_result], ['unknown', 'unknown']);
  assert.deepEqual([reach.own_level, invariant.own_level], [null, null]);
  assert.equal(invariant.counterexample, null);
  assert.ok(events(artifact.graph.serial_use_counterexample).includes('B this.request.start'));
});

test('missing TLC preserves BFS observations and concrete violations without granting a level', async t => {
  const old = process.env.VERYVERI_TLC_JAR;
  t.after(() => { if (old === undefined) delete process.env.VERYVERI_TLC_JAR; else process.env.VERYVERI_TLC_JAR = old; });
  process.env.VERYVERI_TLC_JAR = join(tmpdir(), 'absent-session-checker', 'tla2tools.jar');
  for (const source of [original, mutation(chain, 'this.request(query, timeout)')]) {
    const { rows: [reach, invariant], artifact, files } = await check(source);
    assert.ok(artifact.graph.stats.complete && artifact.graph.overlap_witness);
    assert.deepEqual([reach.own_level, invariant.own_level], [null, null]);
    assert.deepEqual([reach.policy_result, invariant.policy_result], ['unknown', 'unknown']);
    assert.equal(artifact.tlc.invariant.status, 'unknown');
    assert.match(files.get(artifact.tlc.invariant.output), /tlc2.TLC/);
    assert.equal(invariant.counterexample, null);
    if (source !== original) assert.ok(events(artifact.graph.serial_use_counterexample).includes('B this.request.start'));
  }
});

test('TLC timeout on a complete graph leaves both claims unknown', async t => {
  const bin = mkdtempSync(join(tmpdir(), 'veryveri-session-java-'));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(bin, { recursive: true, force: true }); });
  writeFileSync(join(bin, 'java'), '#!/bin/sh\nexec sleep 30\n', {mode: 0o755});
  process.env.PATH = `${bin}:${path}`;
  const { rows, artifact } = await check(original, declarations, { timeoutMs: 300 });
  assert.ok(artifact.graph.stats.complete && artifact.graph.overlap_witness);
  assert.ok(rows.every(row => row.own_level === null && row.policy_result === 'unknown' && !row.completion));
  assert.ok(rows.every(row => row.coverage_gaps.includes('TLC timeout')));
});

test('other model registrations pass through to temporal; bound import aliases are accepted', async () => {
  assert.equal((await check(original, "import {v} from 'veryveri'; v.model({initial:{}}, () => { v.operation(Ledger.prototype.run); });")).rows, null);
  assert.equal((await check(original, 'other.model({}, () => other.serialUse());')).rows, null);
  const renamed = declarations.replace('import { v }', 'import { v as api }').replaceAll('v.', 'api.')
    .replace('import { Z3Session }', 'import { Z3Session as Session }').replace('new Z3Session(', 'new Session(')
    .replace('Z3Session.prototype', 'Session.prototype');
  assert.equal((await check(original, renamed)).rows[1].policy_result, 'satisfied');
});
