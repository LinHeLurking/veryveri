import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { defaults } from '../dist/config.js';
import { analyzeScheduler } from '../dist/properties/scheduler/index.js';
import { digest } from '../dist/report.js';

const spec = resolve('examples/properties/session/session.verify.ts');
const production = resolve('src/function/z3-session.ts');
const original = readFileSync(production, 'utf8');
const declarations = readFileSync(spec, 'utf8');
function check(source = original, model = declarations, options = {}) {
  const sources = new Map([[spec, model], [production, source]]);
  let artifact;
  const rows = analyzeScheduler(spec, { sources, config: {...defaults, ...options},
    artifact(name, contents) { artifact = JSON.parse(contents); return name; } });
  return { rows, artifact, sources };
}
function mutation(old, changed) {
  assert.equal(original.split(old).length, 2, 'mutation must change exactly one site in the current source');
  return original.replace(old, changed);
}

const chain = 'this.queue.then(() => this.request(query, timeout))';
const events = trace => trace.flatMap(step => step.events.map(e => `${e.call} ${e.action}`));

test('serial use of one real session permits overlapping submissions and completes both requests', () => {
  const { rows: [reach, invariant], artifact, sources } = check();
  assert.equal(reach.own_level, 'bounded_proved');
  assert.equal(invariant.own_level, 'bounded_proved');
  assert.equal(invariant.policy_result, 'satisfied');
  assert.equal(artifact.fragment.receiver, 'queue');
  assert.equal(artifact.fragment.publishTail, true);
  const { graph } = artifact;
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

test('direct call starts B while A remains live; witness points at mutated call and pending install', () => {
  const changed = mutation(chain, 'this.request(query, timeout)');
  const { rows: [reach, invariant], artifact } = check(changed);
  assert.equal(reach.policy_result, 'satisfied');
  assert.equal(invariant.policy_result, 'violated');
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
  writeFileSync(entry, declarations.replace('../../../src/function/z3-session.js', './session.js'));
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
  assert.equal(readFileSync(join(out, report.sources[implementation].artifact), 'utf8'), changed);
});

test('JS-only and shadowed session imports cannot certify a TypeScript sibling', t => {
  const root = mkdtempSync(join(tmpdir(), 'veryveri-session-import-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, 'session.verify.ts');
  writeFileSync(entry, declarations.replace('../../../src/function/z3-session.js', './session.js'));
  writeFileSync(join(root, 'session.js'), 'export class Z3Session { run() {} }');
  for (const hasTypeScriptSibling of [false, true]) {
    if (hasTypeScriptSibling) writeFileSync(join(root, 'session.ts'), original);
    const ctx = { config: defaults, sources: new Map(), artifact: name => name };
    const rows = analyzeScheduler(entry, ctx);
    assert.ok(rows.every(row => row.policy_result === 'unknown' && row.own_level === null));
    assert.match(rows[1].stop_reason, /runtime import/);
    assert.equal(rows[1].coverage_trace[0].loc.line, 2);
    assert.ok(!ctx.sources.has(join(root, 'session.ts')));
  }
});

test('a fresh fulfilled receiver and an omitted queue publication both break exclusion', () => {
  const tail = '    this.queue = next.then(\n      () => {},\n      () => {},\n    );\n';
  for (const changed of [mutation(chain, chain.replace('this.queue', 'Promise.resolve()')), mutation(tail, '')]) {
    const { rows: [, invariant] } = check(changed);
    assert.equal(invariant.policy_result, 'violated');
    assert.ok(events(invariant.counterexample).includes('B this.request.start'));
  }
});

test('missing source semantics and truncated exploration cannot produce a bounded proof', () => {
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
    const {rows, artifact} = check(source, declaration, options);
    assert.ok(rows.every(r => !r.completion && r.own_level === null && r.policy_result === 'unknown'));
    assert.match(rows[1].coverage_gaps.join(' '), reason);
    assert.match(artifact.diagnostic, reason);
  }
});

test('other model registrations pass through to temporal; bound import aliases are accepted', () => {
  assert.equal(check(original, "import {v} from 'veryveri'; v.model({initial:{}}, () => { v.operation(Ledger.prototype.run); });").rows, null);
  assert.equal(check(original, 'other.model({}, () => other.serialUse());').rows, null);
  const renamed = declarations.replace('import { v }', 'import { v as api }').replaceAll('v.', 'api.')
    .replace('import { Z3Session }', 'import { Z3Session as Session }').replace('new Z3Session(', 'new Session(')
    .replace('Z3Session.prototype', 'Session.prototype');
  assert.equal(check(original, renamed).rows[1].policy_result, 'satisfied');
});
