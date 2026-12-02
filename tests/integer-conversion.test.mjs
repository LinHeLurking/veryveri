import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, proved } from './helpers/analysis.mjs';

test('integer conversion handles finite numbers, negative zero, signed text and invalid input', async () => {
  const ts = `/** @contract
 * ensure result === 0n
 */
function zero() { return BigInt(-0); }
/** @contract
 * ensure result === true
 */
function omitted() { try { BigInt(); return false; } catch { return true; } }
/** @contract
 * ensure result === -42n
 */
function decimal() { return BigInt('  -42 '); }
/** @contract
 * ensure result === 255n
 */
function hexadecimal() { return BigInt('0xff'); }
/** @contract
 * ensure result === -1n
 */
function fraction() {
  try { return BigInt(-1.75); } catch { return -1n; }
}
/** @contract
 * ensure result === true
 */
function invalid() {
  try { BigInt('bad'); return false; } catch { return true; }
}
/** @contract
 * ensure result === (flag ? 1n : 0n)
 */
function flagValue(flag:boolean) { return BigInt(flag); }
/** @contract
 * ensure result === Number.isInteger(n)
 */
function accepts(n:number) {
  try { BigInt(n); return true; } catch { return false; }
}`;
  const py = `def zero():
    """@contract
    ensure result == 0
    """
    return int(-0.0)
def omitted():
    """@contract
    ensure result == 0
    """
    return int()
def decimal():
    """@contract
    ensure result == -42
    """
    return int('  -42 ')
def unicode_decimal():
    """@contract
    ensure result == 42
    """
    return int('４_２')
def fraction():
    """@contract
    ensure result == -1
    """
    return int(-1.75)
def invalid():
    """@contract
    ensure result == True
    """
    try:
        int('bad')
        return False
    except ValueError:
        return True
def flagValue(flag:bool):
    """@contract
    ensure result == (1 if flag else 0)
    """
    return int(flag)
def bounded(n:float):
    """@contract
    require n >= -1.75 and n <= -1.25
    ensure result == -1
    """
    return int(n)
`;
  for (const [file, source, names] of [
    ['ints.ts', ts, ['hexadecimal','accepts']], ['ints.py', py, ['unicode_decimal','bounded']],
  ]) {
    const results = await analyze(source, file);
    for (const name of ['zero','omitted','decimal','fraction','invalid','flagValue', ...names]) proved(results(name));
    const mutant = source.replace('return BigInt(flag)', 'return BigInt(!flag)').replace('return int(flag)', 'return int(not flag)');
    const witness = (await analyze(mutant, file))('flagValue').find(r => r.counterexample)?.counterexample;
    assert.equal(typeof witness?.inputs.flag, 'boolean');
    assert.equal(BigInt(witness.result), BigInt(!witness.inputs.flag));
  }
});

test('symbolic integers keep decimal signs and split Python NaN from infinity', async () => {
  const py = `def parse(text:str):
    """@contract
    require text == '-42' or text == '+42'
    ensure result == (-42 if text == '-42' else 42)
    """
    return int(text)
def nan(n:float):
    """@contract
    require n != n
    ensure result == True
    """
    try:
        int(n)
        return False
    except ValueError:
        return True
def infinity(n:float):
    """@contract
    require n > 1.7976931348623157e308
    ensure result == True
    """
    try:
        int(n)
        return False
    except OverflowError:
        return True
`;
  const ts = `/** @contract
 * require text === '-42' || text === '+42'
 * ensure result === (text === '-42' ? -42n : 42n)
 */
function parse(text:string) { return BigInt(text); }
`;
  for (const [file, source, names] of [['decimal.ts',ts,['parse']],['decimal.py',py,['parse','nan','infinity']]]) {
    const results = await analyze(source, file);
    for (const name of names) {
      proved(results(name));
      assert.ok(results(name).some(row => row.applicability === 'normal return on legal inputs'));
    }
  }
});
