import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, proved } from './helpers/analysis.mjs';

test('numeric IR conversion preserves boolean values, decimal sign and binary64 rounding', async () => {
  const ts = `/** @contract
 * ensure result === (flag ? 1 : 0)
 */
function booleanValue(flag:boolean) { return Number(flag); }
/** @contract
 * require text === '-42' || text === '+42'
 * ensure result === (text === '-42' ? -42 : 42)
 */
function decimal(text:string) { return Number(text); }
/** @contract
 * ensure result === 9007199254740992
 */
function rounded() { return Number(9007199254740993n); }
/** @contract
 * ensure result === 2.5
 */
function fraction() { return Number('  2.5e0'); }
/** @contract
 * ensure result !== result
 */
function absent() { return Number(undefined); }`;
  const py = `def booleanValue(flag:bool):
    """@contract
    ensure result == (1.0 if flag else 0.0)
    """
    return float(flag)
def decimal(text:str):
    """@contract
    require text == '-42' or text == '+42'
    ensure result == (-42.0 if text == '-42' else 42.0)
    """
    return float(text)
def rounded():
    """@contract
    ensure result == 9007199254740992.0
    """
    return float(9007199254740993)
def fraction():
    """@contract
    ensure result == 2.5
    """
    return float('  2.5e0')
def absent():
    """@contract
    ensure result == True
    """
    try:
        float(None)
    except TypeError:
        return True
    return False`;
  for (const [file,source] of [['floating.py',py],['floating.ts',ts]]) {
    const rows=await analyze(source,file);
    for(const name of ['booleanValue','decimal','rounded','fraction','absent']) proved(rows(name));
    const mutated=source.replace('return float(flag)','return float(not flag)').replace('return Number(flag)','return Number(!flag)');
    const witness=(await analyze(mutated,file))('booleanValue').find(x=>x.counterexample)?.counterexample;
    assert.equal(typeof witness?.inputs.flag,'boolean');
    assert.equal(witness.result,Number(!witness.inputs.flag));
  }
});

test('adding to a conditional safe integer still rounds when it crosses the binary64 precision limit', async () => {
  const rows=await analyze(`/** @contract
 * ensure result === (flag ? 9007199254740992 : 2)
 */
function rounded(flag:boolean) {
  const n = flag ? 9007199254740991 : 0;
  return n + 2;
}`, 'limit.ts');
  proved(rows('rounded'));
});
