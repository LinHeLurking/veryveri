import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, proved } from './helpers/analysis.mjs';
import { extract } from '../dist/frontends/index.js';

for (const py of [false, true])
  test((py ? 'Python' : 'TypeScript') + ' builtin boolean conversion preserves source truth', async () => {
    const file = py ? 'truth.py' : 'truth.ts';
    const source = py
      ? `def text(value:str):
    """
    @contract
    ensure result == (value != "")
    """
    return bool(value)
def omitted():
    """
    @contract
    ensure result == False
    """
    return bool()
def container():
    """
    @contract
    ensure result == False
    """
    return bool([])
def shadowed(bool):
    return bool("")
`
      : `/** @contract
 * ensure result === (value !== "")
 */
export function text(value:string) {return Boolean(value);}
/** @contract
 * ensure result === false
 */
export function omitted() {return Boolean();}
/** @contract
 * ensure result === true
 */
export function container() {return Boolean([]);}
export function shadowed(Boolean:(text:string)=>boolean) {return Boolean("");}
`;
    const ir = extract([file], new Map([[file, source]]))[0];
    const fn = (name) => ir.functions.find((f) => f.name === name).body[0].expr;
    assert.equal(fn('text').op, 'truth');
    assert.equal(fn('container').op, 'truth');
    assert.equal(fn('omitted').value, false);
    assert.notEqual(fn('shadowed').op, 'truth');
    const rows = await analyze(source, file);
    for (const name of ['text', 'container', 'omitted']) proved(rows(name));
    const mutated = source.replace(
      py ? 'return bool(value)' : 'return Boolean(value)',
      py ? 'return True' : 'return true',
    );
    const bad = await analyze(mutated, file);
    assert.equal(bad('text').find((r) => r.policy_result === 'violated')?.counterexample?.inputs.value, '');
  });
