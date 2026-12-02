import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/audit-unknown-pairs.mjs', import.meta.url));
const fixtures = new URL('./fixtures/unknowns/', import.meta.url);
const read = (name) => readFileSync(new URL(name, fixtures), 'utf8');
const original = JSON.parse(read('baseline.jsonl').split('\n')[0]);
const domains = JSON.parse(read('domains.json'));
const supplemental = JSON.parse(read('optional-callables.json'));

test('pair audit checks the frozen source for both direct IDs and inherited paths', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'veryveri-pairs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const text = '// a later source version at the same location\n';
  const digest = createHash('sha256').update(text).digest('hex');
  const artifact = 'source.ts';
  const file = join(dir, 'report.json');
  writeFileSync(join(dir, artifact), text);
  const examples = [
    {
      file: original.symbol.split('::')[0],
      id: original.id,
      symbol: original.symbol,
      scope: original.scope,
      path: original.path,
      reason: original.reason,
      line: Number(original.site.split(':').at(-2)),
      column: Number(original.site.split(':').at(-1)),
      assumptions: domains[original.inputs],
    },
    {
      file: supplemental.source,
      id: supplemental.examples[0].id,
      symbol: supplemental.symbol,
      scope: supplemental.examples[0].scope,
      path: supplemental.examples[0].path,
      reason: supplemental.reason,
      line: supplemental.site,
      column: 1,
      assumptions: [],
    },
  ];
  const link = supplemental.examples[0].observedAt[0];
  examples.push({
    ...examples[1],
    id: link.id,
    path: link.path,
    reason: link.reason,
    line: link.site.line,
    column: link.site.column,
  });
  // An otherwise-identical new claim must also fail the same-source path check.
  examples.push({ ...examples[0], id: 'claim-new' });
  const report = { sources: {}, evidence: [] };
  for (const row of examples) {
    report.sources[row.file] = { sha256: digest, artifact };
    report.evidence.push({
      claim_id: row.id,
      policy_result: 'unknown',
      symbol: row.symbol,
      scope: row.scope,
      path_condition: row.path,
      assumptions: row.assumptions,
      coverage_gaps: [row.reason],
      source_origin: { file: row.file, line: row.line, column: row.column, version: digest },
    });
  }
  writeFileSync(file, JSON.stringify(report));
  const audit = execFileSync(process.execPath, [script, file], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map(JSON.parse);
  assert.equal(audit.length, 4);
  for (const row of audit) {
    assert.equal(row.registration, 'unregistered');
    assert.equal(row.baselineRelation, 'different-source');
    assert.equal(row.test, undefined);
  }
  report.evidence[0].source_origin.version = '0'.repeat(64);
  writeFileSync(file, JSON.stringify(report));
  assert.match(
    spawnSync(process.execPath, [script, file], { encoding: 'utf8' }).stderr,
    /Unverified claim source/,
  );
  writeFileSync(join(dir, artifact), 'changed after the report was written');
  assert.match(
    spawnSync(process.execPath, [script, file], { encoding: 'utf8' }).stderr,
    /Archived source hash mismatch/,
  );
});
