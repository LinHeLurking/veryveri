import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const fixtures = fileURLToPath(new URL('../../examples/properties', import.meta.url));
const hash = data => createHash('sha256').update(data).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
function run(cwd, args, status = 0) {
  const child = spawnSync(process.execPath, [cli, ...args], {cwd, encoding: 'utf8', timeout: 180_000});
  assert.equal(child.status, status, child.error?.message ?? `${child.stdout}\n${child.stderr}`);
  return child.stdout;
}
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'veryveri-native-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  // Concurrent integration suites also launch Lean and TLC on this machine.
  writeFileSync(join(dir, 'veryveri.json'), JSON.stringify({timeout_ms: 60_000}));
  return dir;
}

test('one CLI run links native assertions to source-bound Lean proofs and replays an archived theorem offline', t => {
  const dir = temp(t);
  for (const language of ['ts', 'python']) cpSync(join(fixtures, language), join(dir, language), {recursive: true});
  run(dir, ['test', 'ts', 'python', '--out', 'report', '--mode', 'symbolic']);
  const out = join(dir, 'report');
  const report = json(join(out, 'report.json'));
  assert.equal(report.test_mode, 'symbolic');
  for (const [ref, digest] of Object.entries(report.artifacts)) assert.equal(hash(readFileSync(join(out, ref))), digest);
  const document = json(join(out, report.ir_artifact));
  assert.equal(document.format, 'veryveri.tests');
  assert.deepEqual(new Set(document.programs.map(p => p.language)), new Set(['typescript', 'python']));
  const claims = new Map(report.evidence.map(row => [row.claim_id, row]));
  for (const [unique, delivery, table] of [
    ['uniqueIds matches pairwise comparison', 'delivery has distinct IDs', 'table values have distinct IDs'],
    ['unique_ids agrees with pairwise ID comparisons', 'delivered rows have distinct IDs', 'table values have distinct IDs'],
  ]) {
    const proof = name => report.evidence.find(row => row.symbol === name && row.effective_level === 'proved' && row.backend_artifact?.endsWith('.lean') &&
      (name !== table || row.source_origin.file.includes(unique.startsWith('uniqueIds') ? '/ts/' : '/python/')));
    assert.ok(proof(unique), `missing theorem for ${unique}`);
    assert.ok(proof(table), `missing ${unique} language table theorem: ${report.evidence.filter(row => row.symbol === table).map(row => row.stop_reason).join('\n')}`);
    assert.ok(proof(delivery)?.dependencies.some(id => claims.get(id)?.symbol === unique), `${delivery} must depend on the checked boolean result`);
    assert.ok(existsSync(join(out, proof(unique).backend_result_artifact)));
  }
  assert.ok(report.evidence.some(row => row.effective_level === 'proved' && row.backend_artifact?.endsWith('.smt2')));
  const archive = report.evidence.find(row => row.symbol === 'uniqueIds matches pairwise comparison' && row.backend_artifact?.endsWith('.lean')).backend_result_artifact;
  const offline = temp(t);
  cpSync(join(out, archive), join(offline, 'proof.json'));
  const replay = JSON.parse(run(offline, ['replay', 'proof.json']));
  assert.equal(replay.ok, true, replay.reason);
  const production = join(dir, 'ts/ids.ts');
  const original = readFileSync(production, 'utf8');
  writeFileSync(production, original.replace('rows.map(row => row.id)', 'rows.map((row, i) => `${i}:${row.id}`)'));
  const current = JSON.parse(run(offline, ['replay', 'proof.json', '--current'], 1));
  assert.equal(current.ok, false);
  assert.match(current.reason, /source|digest/i);
});

test('discarding the predicate breaks delivery while the checked uniqueness theorem stays valid', t => {
  const dir = temp(t);
  for (const [language, file, guarded, discarded] of [
    ['ts', 'delivery.ts', 'return uniqueIds(rows) ? rows : [];', 'uniqueIds(rows); return rows;'],
    ['python', 'batch.py', 'if unique_ids(rows):\n        return rows\n    return []', 'unique_ids(rows)\n    return rows'],
  ]) {
    cpSync(join(fixtures, language), join(dir, language), {recursive: true});
    const path = join(dir, language, file);
    const source = readFileSync(path, 'utf8');
    assert.ok(source.includes(guarded));
    writeFileSync(path, source.replace(guarded, discarded));
  }
  run(dir, ['test', 'ts', 'python', '--out', 'report'], 1);
  const rows = json(join(dir, 'report/report.json')).evidence;
  const proofs = rows.filter(row => row.judgment === 'lean_property' && row.effective_level === 'proved');
  assert.ok(proofs.some(row => row.symbol === 'uniqueIds matches pairwise comparison'));
  assert.ok(proofs.some(row => row.symbol === 'unique_ids agrees with pairwise ID comparisons'));
  const failed = rows.filter(row => row.policy_result === 'violated');
  assert.deepEqual(new Set(failed.map(row => row.symbol)), new Set(['delivery has distinct IDs', 'delivered rows have distinct IDs']));
  assert.ok(failed.every(row => row.counterexample.inputs.rows[0].id === row.counterexample.inputs.rows[1].id));
});

test('fixed native tests replay all three bad implementations on duplicate IDs in both hosts', t => {
  const dir = temp(t);
  const replacements = {
    ts: {
      'ids.ts': [['rows.map(row => row.id)', 'rows.map((row, i) => `${i}:${row.id}`)'],
        ['rows.map(row => [row.id, row]', 'rows.map((row, i) => [i, row]']],
      'delivery.ts': [['return uniqueIds(rows) ? rows : [];', 'uniqueIds(rows); return rows;']],
    },
    python: {
      'batch.py': [["{row['id'] for row in rows}", "{(i, row['id']) for i, row in enumerate(rows)}"],
        ["{row['id']: row for row in rows}", '{i: row for i, row in enumerate(rows)}'],
        ['if unique_ids(rows):\n        return rows\n    return []', 'unique_ids(rows)\n    return rows']],
    },
  };
  for (const [language, modules] of Object.entries(replacements)) {
    cpSync(join(fixtures, language), join(dir, language), {recursive: true});
    for (const [name, edits] of Object.entries(modules)) {
      const path = join(dir, language, name);
      let text = readFileSync(path, 'utf8');
      for (const [old, next] of edits) {
        assert.ok(text.includes(old), `mutation no longer applies to ${name}`);
        text = text.replace(old, next);
      }
      writeFileSync(path, text);
    }
  }
  run(dir, ['test', 'ts', 'python', '--out', 'report'], 1);
  const report = json(join(dir, 'report/report.json'));
  const failures = report.evidence.filter(row => row.policy_result === 'violated' && row.judgment.startsWith('host_'));
  for (const language of ['ts', 'python']) {
    const local = failures.filter(row => row.source_origin.file.startsWith(join(dir, language) + '/'));
    assert.equal(new Set(local.map(r => r.symbol)).size, 3, JSON.stringify(local));
    for (const row of local) {
      const [first, second] = row.counterexample.inputs.rows;
      assert.equal(first.id, second.id);
      assert.ok(!report.evidence.some(r => r.source_origin.file === row.source_origin.file && r.symbol === row.symbol && r.own_level === 'proved'));
    }
  }
});
