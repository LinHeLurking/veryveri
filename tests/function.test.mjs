import assert from 'node:assert/strict';
import test from 'node:test';
import { defaults } from '../dist/config.js';
import { extract } from '../dist/frontends/index.js';
import { analyzeFunctions } from '../dist/function/index.js';
import { finalizeEvidence } from '../dist/evidence/index.js';

async function check(source, options = {}) {
  const sources = new Map([['case.py', source]]);
  const config = { ...defaults, ...options };
  return finalizeEvidence(await analyzeFunctions(extract(['case.py'], sources), { sources, config, artifact: name => name }), config);
}

test('enabled assertions certify continuation at their exact source site', async () => {
  const source = `def guarded(x: int) -> int:
    assert x >= 0
    return x
`;
  for (const enabled of [true, false]) {
    const rows = await check(source, { asserts: enabled });
    const guard = rows.find(row => row.judgment === 'runtime_guard');
    assert.ok(guard);
    assert.equal(guard.source_origin.line, 2);
    assert.equal(guard.effective_level, enabled ? 'runtime_checked' : null);
    assert.equal(guard.backend_artifact, null);
  }
});

test('a matching entry rejection checks its precondition and an unrelated condition stays open', async () => {
  const source = `def checked(x: int) -> int:
    """@contract
    require x >= 0
    require x > 4
    """
    if not (x >= 0):
        raise ValueError('negative')
    return x
`;
  const rows = await check(source);
  const guards = rows.filter(row => row.judgment === 'entry_guard');
  assert.equal(guards.length, 2);
  assert.deepEqual(guards.map(row => row.effective_level), ['runtime_checked', null]);
  const raised = rows.find(row => row.judgment === 'source_exception');
  assert.equal(raised.source_origin.line, 7);
  assert.equal(raised.effective_level, null);
});

test('a guard certifies only the scalar return reached through it', async () => {
  const block = `def guarded(x: int) -> int:
    """@contract
    ensure result >= 0
    """
    assert x >= 0
    return x
`;
  for (const [source, expected] of [
    [block, 'runtime_checked'],
    [block.replace('    assert x >= 0', '    if x < 0:\n        return x\n    assert x >= 0'), null],
    [block.replace('    assert x >= 0', '    try:\n        assert x >= 0\n    except AssertionError:\n        return x'), null],
  ]) {
    const rows = await check(source);
    const result = rows.find(row => row.judgment === 'normal_postcondition');
    assert.equal(result?.effective_level, expected);
    if (expected) assert.ok(result.dependencies.some(id => rows.find(r => r.claim_id === id)?.judgment === 'runtime_guard'));
  }
});

test('unordered floating-point values keep a complemented guard open', async () => {
  const rows = await check(`def nonnegative(x: float) -> float:
    """@contract
    require x >= 0
    """
    if x < 0:
        raise ValueError('negative')
    return x
`);
  assert.equal(rows.find(row => row.judgment === 'entry_guard')?.policy_result, 'unknown');
});

test('an explicit unsafe interface retains its source, reason and digest without granting the caller a proof', async () => {
  const source = `def external(x: int) -> int:
    """@contract
    verify: unsafe_proved
    ensure result >= 0
    modifies none
    raises none
    reason: signed platform interface
    """
    return opaque(x)

def caller(x: int) -> int:
    """@contract
    ensure result >= 0
    """
    return external(x)
`;
  const rows = await check(source);
  const declaration = rows.find(row => row.symbol.endsWith('::external') && row.policy_result === 'unsafe');
  assert.ok(declaration);
  assert.equal(declaration.effective_level, null);
  const [scope] = declaration.trusted_scopes;
  assert.match(scope.reason, /signed platform interface/);
  assert.equal(scope.loc.file, 'case.py');
  assert.match(scope.digest, /^[a-f0-9]{64}$/);
  const caller = rows.find(row => row.symbol.endsWith('::caller') && row.judgment === 'normal_postcondition');
  assert.equal(caller.policy_result, 'unknown');
  assert.deepEqual(caller.trusted_scopes, []);
});
