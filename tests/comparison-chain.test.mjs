import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { analyze, proved } from './helpers/analysis.mjs';
import { extract } from '../dist/frontends/index.js';

const py = `from dataclasses import dataclass
@dataclass(frozen=True)
class Item:
    n: int

def once(x:int):
    """@contract
    ensure result == (1 if 0 < x and x < 3 else 2)
    """
    items = [Item(-4), Item(x)]
    ok = 0 < items.pop().n < 3
    return len(items) if ok else len(items) + 1

def ordered():
    """@contract
    ensure result == True
    """
    items = [3, 2, 1]
    return items.pop() < items.pop() < items.pop() and len(items) == 0

def short():
    """@contract
    ensure result == False
    """
    return 9 < 4 + 1 < 1 // 0

def nested():
    """@contract
    ensure result == True
    """
    return 0 < (3 < 4 < 5) < 2
`;
const js = `/** @contract
 * ensure result === ((0n < x && x < 3n) ? 1 : 2)
 */
function once(x:bigint) {
  const items = [{n:-4n},{n:x}];
  const middle = items.pop()!.n;
  const ok = 0n < middle && middle < 3n;
  return ok ? items.length : items.length+1;
}
`;
test('a comparison evaluates its middle operand once, including an attribute of a popped object', async () => {
  const file='ordered.py';
  const [ir] = extract([file],new Map([[file,py]]));
  const assignment=ir.functions.find(f=>f.name==='once').body.find(s=>s.target==='ok');
  assert.equal(assignment.expr.op,'compareChain');
  assert.deepEqual(assignment.expr.operators,['<','<']);
  assert.equal(JSON.stringify(assignment.expr).split('"op":"popSequence"').length-1,1);
  for(const [file,source] of [['ordered.py',py],['ordered.ts',js]]){
    const rows=await analyze(source,file);
    proved(rows('once'));
    if(file.endsWith('.py')) for(const name of ['ordered','short','nested']) proved(rows(name));
    const mutant=source.replace(' < 3\n    return len(items)', ' < 2\n    return len(items)')
      .replace('middle < 3n;', 'middle < 2n;');
    const witness=(await analyze(mutant,file))('once').find(row=>row.counterexample)?.counterexample;
    assert.equal(witness?.inputs.x,2);
    const actual = file.endsWith('.py')
      ? Number(execFileSync('python3',['-I','-c',mutant+'\nprint(once(2))'],{encoding:'utf8'}))
      : runInNewContext(ts.transpileModule(mutant,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText+'\nonce(2n)');
    assert.equal(witness.result,actual);
    assert.equal(actual,2);
  }
});
