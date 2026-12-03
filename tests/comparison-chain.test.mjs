import assert from 'node:assert/strict';
import test from 'node:test';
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
test('a comparison evaluates its middle operand once, including an attribute of a popped object', async () => {
  const file='ordered.py';
  const [ir] = extract([file],new Map([[file,py]]));
  const assignment=ir.functions.find(f=>f.name==='once').body.find(s=>s.target==='ok');
  assert.equal(assignment.expr.op,'compareChain');
  assert.deepEqual(assignment.expr.operators,['<','<']);
  assert.equal(JSON.stringify(assignment.expr).split('"op":"popSequence"').length-1,1);
});
