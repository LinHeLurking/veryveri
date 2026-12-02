import assert from "node:assert/strict";
import test from 'node:test';
import { analyze, proved, pairedCoverage } from './helpers/analysis.mjs';

test('instance method frame, Python keyword/default arguments, type guards, bounded recursive evaluation', async () => {
  const of = await analyze(
    `from dataclasses import dataclass
@dataclass(frozen=True)
class Box:
    value: str
    def read(self) -> str:
        return self.value
    def use(self) -> str:
        """
        @contract
        ensure result == self.value
        """
        return self.read()

def minus(first:int, *, second:int=2) -> int:
    """
    @contract
    ensure result == first - second
    """
    return first-second

def use(n:int) -> int:
    """
    @contract
    ensure result == n - 2
    """
    return minus(first=n)

def tag(v:str | None) -> bool:
    """
    @contract
    ensure result == (v is not None)
    """
    return isinstance(v,str)

def down(n:int) -> int:
    """
    @contract
    verify: bounded_proved
    bounds: n=0..3
    ensure result == 0
    """
    if n <= 0:
        return 0
    return down(n-1)
`,
    'case.py',
  );
  for (const name of ['Box.use', 'use', 'tag', 'down']) proved(of(name));
});
test('a symbolic Python subscript distinguishes the two valid indices and the caught IndexError', async () => {
  const of = await analyze(
    `def pick(i:int) -> str:
    """
    @contract
    ensure result == ("item" if i == 0 or i == -1 else "absent")
    """
    try:
        return ["item"][i]
    except IndexError:
        return "absent"
`,
    'case.py',
  );
  proved(of('pick'));
});
test('paired coverage and counterexamples in py', () => pairedCoverage('py'));

test('distinct strings in a list of unknown length', async () => {
  const source = `def count(xs: list[str]) -> int:
    """
    @contract
    ensure (result == 0) == (len(xs) == 0)
    ensure result <= len(xs)
    """
    return len(set(xs))
`;
  proved((await analyze(source, 'case.py'))('count'));
  const mutant = await analyze(source.replace('result <= len(xs)', 'result == len(xs)'), 'case.py');
  const witness = mutant('count').find(r => r.counterexample)?.counterexample;
  assert.equal(witness.result, new Set(witness.inputs.xs).size);
  assert.ok(witness.result < witness.inputs.xs.length);
});

test('AST refinement preserves the open Python input case and reports a wrong constructor', async () => {
  const of = await analyze(`import ast
def explicit(node:ast.AST):
    """@contract
    ensure result == isinstance(node,ast.Name)
    """
    return isinstance(node,ast.Attribute)
def open_node(node):
    """@contract
    ensure result == isinstance(node,ast.Name)
    """
    return isinstance(node,ast.Name)
def parsed():
    """@contract
    ensure result == 'answer'
    """
    source='answer'
    tree=ast.parse(source, mode='eval')
    return tree.body.id
def dynamic(source:str):
    """@contract
    ensure result == 'Name'
    """
    return ast.parse(source,mode='eval').body.__class__.__name__`, 'tree.py');
  const witness = of('explicit').find(r => r.policy_result === 'violated')?.counterexample;
  assert.ok(['Name','Attribute'].includes(witness?.inputs.node['#astClass']));
  assert.ok(of('open_node').some(r => r.policy_result === 'satisfied'));
  assert.ok(of('open_node').some(r => r.policy_result === 'unknown'));
  proved(of('parsed'));
  assert.ok(of('dynamic').some(r => r.coverage_gaps.includes('ast.parse needs concrete source text')));
});
