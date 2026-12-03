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
  return status === 2 ? child.stderr : child.stdout;
}
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'veryveri-native-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  // Concurrent integration suites also launch Lean and TLC on this machine.
  writeFileSync(join(dir, 'veryveri.json'), JSON.stringify({timeout_ms: 60_000}));
  return dir;
}

test('CLI checks properties without importing either language’s test modules and rejects removed modes', t => {
  const dir = temp(t);
  writeFileSync(join(dir, 'limit.test.ts'), `import { v } from 'veryveri';
v.property('below two', (x: bigint) => { v.ensure(x < 2n); });`);
  writeFileSync(join(dir, 'side-effect.test.ts'), `import { v } from 'veryveri';
import { writeFileSync } from 'node:fs';
writeFileSync('ts-loaded', 'yes');
v.property('TS declaration', () => { v.ensure(true); });`);
  writeFileSync(join(dir, 'side_effect.verify.py'), `from veryveri import v
open('py-loaded', 'w').close()
@v.property('Python declaration')
def declared():
    v.ensure(True)
`);
  for (const mode of ['finite', 'examples']) {
    const message = run(dir, ['test', '.', '--mode', mode], 2);
    assert.match(message, new RegExp(`Unsupported test mode '${mode}'`));
  }
  for (const mode of ['symbolic', 'all']) {
    const options = mode === 'all' ? ['--mode', 'all'] : [];
    run(dir, ['test', '.', '--out', mode, ...options]);
    const report = json(join(dir, mode, 'report.json'));
    assert.equal(report.test_mode, mode);
    assert.equal(existsSync(join(dir, 'ts-loaded')), false);
    assert.equal(existsSync(join(dir, 'py-loaded')), false);
    const unproved = report.evidence.filter(row => row.symbol === 'below two');
    assert.ok(unproved.length);
    assert.ok(unproved.every(row => row.policy_result === 'unknown' && row.effective_level === null));
    for (const name of ['TS declaration', 'Python declaration']) {
      const blocked = report.evidence.find(row => row.symbol === name);
      assert.equal(blocked?.policy_result, 'unknown');
      assert.ok(blocked.coverage_trace.length);
    }
  }
});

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

test('discarding the guard loses the delivery proof while the checked uniqueness theorem stays valid', t => {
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
  run(dir, ['test', 'ts', 'python', '--out', 'report']);
  const rows = json(join(dir, 'report/report.json')).evidence;
  const proofs = rows.filter(row => row.judgment === 'lean_property' && row.effective_level === 'proved');
  assert.ok(proofs.some(row => row.symbol === 'uniqueIds matches pairwise comparison'));
  assert.ok(proofs.some(row => row.symbol === 'unique_ids agrees with pairwise ID comparisons'));
  for (const name of ['delivery has distinct IDs', 'delivered rows have distinct IDs']) {
    const obligations = rows.filter(row => row.symbol === name);
    assert.ok(obligations.length > 0);
    assert.ok(obligations.every(row => row.effective_level === null));
  }
});

test('source-bound properties withhold proofs for all three mutated implementations in both languages', t => {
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
  run(dir, ['test', 'ts', 'python', '--out', 'report']);
  const report = json(join(dir, 'report/report.json'));
  for (const [language, unique, delivery] of [
    ['ts', 'uniqueIds matches pairwise comparison', 'delivery has distinct IDs'],
    ['python', 'unique_ids agrees with pairwise ID comparisons', 'delivered rows have distinct IDs'],
  ]) {
    const local = report.evidence.filter(row => row.source_origin.file.startsWith(join(dir, language) + '/'));
    for (const name of [unique, delivery, 'table values have distinct IDs']) {
      const obligations = local.filter(row => row.symbol === name);
      assert.ok(obligations.length > 0, `missing ${language} assertion for ${name}`);
      assert.ok(obligations.every(row => row.effective_level === null), `unsound proof for ${name}`);
    }
  }
});
