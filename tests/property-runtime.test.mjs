import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { v } from '../dist/runtime/index.js';
import { resolveSourceImport } from '../dist/runtime/source-path.js';

test('snapshot preserves aliases, cyclic references, frozen arrays and null prototypes', () => {
  const row = Object.assign(Object.create(null), { id: 1n });
  const rows = Object.freeze([row, row]);
  row.rows = rows;
  const before = v.snapshot(rows);
  row.id = 2n;
  assert.equal(before[0].id, 1n);
  assert.equal(before[0], before[1]);
  assert.equal(before[0].rows, before);
  assert.equal(Object.getPrototypeOf(before[0]), null);
  assert.ok(Object.isFrozen(before));
});

test('source-import resolution agrees on explicit files and excludes unsupported fallback paths', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'veryveri-source-import-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file) {
    const path = join(root, file);
    writeFileSync(path, '');
    return path;
  }
  const importer = write('entry.ts');
  const source = write('module.ts');
  write('module.js');
  const esm = write('esm.mts');
  const tsx = write('view.tsx');
  write('types.d.ts');
  for (const specifier of ['./module.js', './module.ts', './module']) {
    assert.equal(resolveSourceImport(specifier, importer), source);
  }
  assert.equal(resolveSourceImport('./esm.mjs', importer), esm);
  assert.equal(resolveSourceImport('./view.tsx', importer), tsx);
  for (const specifier of [
    './absent',
    'module',
    './types.d.ts',
    './module?revision',
    './bad%xx',
    './a%2Fb',
  ]) {
    assert.equal(resolveSourceImport(specifier, importer), undefined);
  }
});
