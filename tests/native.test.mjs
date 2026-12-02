import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, proved } from './helpers/analysis.mjs';

test('literal native inputs from entry conditions keep their open complement and real outputs', async () => {
  const ts = await analyze(`import {createHash} from 'node:crypto';
/** @contract
 * require text === 'abc'
 * ensure result === 'incorrect'
 */
function wrong(text:string){return createHash('sha256').update(text).digest('hex');}
/** @contract
 * ensure result === 'incorrect'
 */
function open(text:string){return createHash('sha256').update(text).digest('hex');}`);
  const wrong = ts('wrong').find((r) => r.policy_result === 'violated')?.counterexample;
  assert.equal(wrong?.inputs.text, 'abc');
  assert.equal(wrong?.result, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.ok(ts('open').some((r) => r.coverage_gaps.includes('SHA-256 needs concrete input bytes or text')));
});

test('path parents follow the native lexical treatment of trailing slashes', async () => {
  const ts = await analyze(`import * as path from 'node:path';
/** @contract
 * require value === 'a/b/../'
 * ensure result === 'a/b'
 */
function parent(value:string){return path.dirname(value);}`);
  const py = await analyze(
    `from pathlib import Path
def parent(value:str):
    """@contract
    require value == 'a/b/../'
    ensure result == 'a/b'
    """
    return str(Path(value).parent)`,
    'pathcase.py',
  );
  proved(ts('parent'));
  proved(py('parent'));
});
