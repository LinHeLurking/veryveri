import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
test('同一请求模型仅切换调度公平性，TLC 给出全模型结论或循环反例', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'vv-machine-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = readFileSync(join(root, 'examples/machines/request.py'), 'utf8');
  writeFileSync(join(cwd, 'request.py'), source);
  const results = [];
  for (const fairness of [true, false]) {
    const out = String(fairness);
    writeFileSync(join(cwd, 'config.json'), JSON.stringify({ fairness }));
    execFileSync(
      process.execPath,
      [join(root, 'dist/cli.js'), 'check', 'request.py', '--config', 'config.json', '--out', out],
      { cwd },
    );
    const file = (path) => readFileSync(join(cwd, out, path), 'utf8');
    const r = JSON.parse(file('report.json'));
    const e = r.evidence.find((e) => e.judgment === 'Temporal' && e.predicate === 'accepted leads_to done');
    assert.ok(e?.backend_artifact && e.source_origin.file === 'request.py');
    assert.equal(e.bounds.initial.accepted, false);
    assert.ok(e.scope && e.tool_versions.TLC);
    const manifest = JSON.parse(file(e.backend_artifact));
    assert.equal(file(manifest.specification).includes('WF_node('), fairness);
    assert.match(file(manifest.configuration), /PROPERTY Claim/);
    assert.match(file(manifest.output), /TLC/);
    assert.ok(JSON.parse(file(manifest.source_map)).operations.some((o) => o.name === 'finish'));
    results.push(e);
  }
  assert.deepEqual(
    [results[0].policy_result, results[0].effective_level, results[0].completion],
    ['satisfied', 'bounded_proved', true],
  );
  assert.equal(results[1].policy_result, 'violated');
  assert.ok(results[1].counterexample.cycle.every((step) => step.state.accepted && !step.state.done));
  assert.equal(results[1].source_origin.version, results[0].source_origin.version);
});
