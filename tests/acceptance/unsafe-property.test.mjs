import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const programs = {
  'contracts.test.ts': `import { v } from 'veryveri';
v.unsafe_property('left', (x: boolean, y: boolean) => { v.ensure(x); });
v.unsafe_property('right', (x: boolean, y: boolean) => { v.ensure(y); });
v.property('both', (x: boolean, y: boolean) => { v.ensure(x && y); });`,
  'contracts.verify.py': `from veryveri import v
@v.unsafe_property('left')
def left(x: bool, y: bool):
    v.ensure(x)
@v.unsafe_property('right')
def right(x: bool, y: bool):
    v.ensure(y)
@v.property('both')
def both(x: bool, y: bool):
    v.ensure(x and y)
`,
};
for (const [file, source] of Object.entries(programs)) test(`${file} reports both premises of the Lean theorem and their audit status`, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'vv-unsafe-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  writeFileSync(join(cwd, file), source);
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  const check = (trust, audits = {}) => {
    writeFileSync(join(cwd, 'veryveri.json'), JSON.stringify({trust, audits, timeout_ms: 60000}));
    const summary = run('test', file, '--out', 'report');
    const report = JSON.parse(readFileSync(join(cwd, 'report/report.json'), 'utf8'));
    const declarations = report.evidence.filter(row => row.judgment === 'unsafe_property');
    assert.equal(declarations.length, 2, JSON.stringify(report.diagnostics));
    for (const declaration of declarations) {
      const [scope] = declaration.trusted_scopes;
      const allowed = trust === 'allow' || (trust === 'approved' && audits[scope.symbol] === scope.digest);
      assert.equal(declaration.policy_result, allowed ? 'unsafe' : 'unmet');
      assert.equal(declaration.own_level, null);
      assert.equal(declaration.effective_level, null);
      assert.equal(declaration.backend_artifact, null);
    }
    const root = report.evidence.find(row => row.symbol === 'both' && row.judgment === 'lean_property');
    assert.equal(root?.own_level, 'proved', JSON.stringify(report.evidence));
    assert.match(root.backend_artifact, /\.lean$/);
    assert.deepEqual(new Set(root.risk_paths.map(path => path.claims.at(-1))), new Set(declarations.map(row => row.claim_id)));
    return {root, summary};
  };
  const {root, summary} = check('allow');
  assert.equal(root.policy_result, 'satisfied');
  const shown = run('show', 'report/report.json', '--claim', root.claim_id);
  const audits = {};
  for (const {claims, trusted_scope: scope} of root.risk_paths) {
    const {file, line, column} = scope.loc;
    const chain = `unsafe ${claims.join(' -> ')} -> ${scope.symbol} (unaudited) at ${file}:${line}:${column}`;
    assert.ok(summary.includes(chain), summary);
    assert.ok(shown.includes(chain), shown);
    audits[scope.symbol] = scope.digest;
  }
  assert.equal(check('deny').root.policy_result, 'unmet');
  const approved = check('approved', audits).root;
  assert.equal(approved.policy_result, 'satisfied');
  assert.ok(approved.trusted_scopes.every(scope => scope.audit_status === 'approved'));
  audits[approved.trusted_scopes[0].symbol] = '0'.repeat(64);
  const stale = check('approved', audits).root;
  assert.equal(stale.policy_result, 'unmet');
  assert.ok(stale.trusted_scopes.some(scope => scope.audit_status === 'stale'));
});

for (const [entry, files] of Object.entries({
  'external.test.ts': {
    'library.d.ts': 'export declare function adjust(x: bigint): bigint;',
    'library.js': "import {writeFileSync} from 'node:fs'; writeFileSync('executed', 'yes');",
    'external.test.ts': `import {v} from 'veryveri';
import {adjust} from './library.js';
v.unsafe_property('interface', (x: bigint) => { v.ensure(adjust(x) === x); });
v.property('consumer', (x: bigint) => { v.ensure(adjust(x) === x); });`,
  },
  'external.verify.py': {
    'library.pyi': 'def adjust(x: int) -> int: ...',
    'library.py': "open('executed', 'w').close()",
    'external.verify.py': `from veryveri import v
from library import adjust
@v.unsafe_property('interface')
def interface(x: int):
    v.ensure(adjust(x) == x)
@v.property('consumer')
def consumer(x: int):
    v.ensure(adjust(x) == x)
`,
  },
})) test(`${entry} records the imported interface and leaves its unsupported application open`, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'vv-interface-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
  execFileSync(process.execPath, [cli, 'test', entry, '--out', 'out'], {cwd});
  assert.equal(existsSync(join(cwd, 'executed')), false);
  const { evidence } = JSON.parse(readFileSync(join(cwd, 'out/report.json'), 'utf8'));
  const declaration = evidence.find(row => row.symbol === 'interface');
  assert.equal(declaration?.policy_result, 'unsafe');
  assert.equal(declaration.effective_level, null);
  const caller = evidence.find(row => row.symbol === 'consumer');
  assert.equal(caller?.policy_result, 'unknown');
  assert.equal(caller.effective_level, null);
  assert.ok(caller.assumptions.some(text => text.includes('initialization')));
});
