import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, proved } from './helpers/analysis.mjs';

const typescript = `
type First = { kind:'first', fields:Record<string,string> };
type Second = { kind:'second', fields:Record<string,string> };

/** @contract
 * ensure result === 'first'
 */
function kind(r: First | Second): string { return r.kind; }

/** @contract
 * ensure result === 'first'
 */
function forward(r: First) { return kind(r); }

/** @contract
 * ensure result === rows.length
 */
function count(rows: First[]) { return rows.length; }

/** @contract
 * ensure result === 1
 */
function packed(r: First) { return count([r]); }

/** @contract
 * ensure result === 'first'
 */
function retag(r: First) {
  const alias: {kind:string} = r;
  alias.kind = 'second';
  return kind(r);
}
`;
const python = `
from dataclasses import dataclass
from typing import Literal, Union

@dataclass
class First:
    kind: Literal['first']
    fields: dict[str,str]

@dataclass
class Second:
    kind: Literal['second']
    fields: dict[str,str]

def kind(r: Union[First,Second]) -> str:
    """
    @contract
    ensure result == 'first'
    """
    return r.kind

def forward(r: First) -> str:
    """
    @contract
    ensure result == 'first'
    """
    return kind(r)

def count(rows: list[First]) -> int:
    """
    @contract
    ensure result == len(rows)
    """
    return len(rows)

def packed(r: First) -> int:
    """
    @contract
    ensure result == 1
    """
    return count([r])

def retag(r: First) -> str:
    """
    @contract
    ensure result == 'first'
    """
    alias = r
    alias.kind = 'second'
    return kind(r)
`;

for (const [ext, source] of [['ts', typescript], ['py', python]]) {
  test(ext + ' forwards an unchanged tagged input and rechecks it after an alias write', async () => {
    const rows = await analyze(source, 'forward.' + ext);
    const forward = rows('forward');
    proved(forward);
    proved(rows('packed'));
    assert.ok(forward.some(r => r.dependencies.length > 0));
    assert.ok(rows('kind').some(r => r.policy_result === 'violated' && r.counterexample));
    assert.ok(rows('retag').some(r => r.policy_result === 'unknown' &&
      r.coverage_gaps.some(g => g.includes('argument type') || g.includes('parameter types'))));
  });
}

const optionalTS = `
/** @contract
 * ensure result === (text ?? 'empty')
 */
function fallback(text: string | undefined): string {
  return text === undefined ? 'empty' : text;
}
/** @contract
 * ensure r.text !== undefined || result === 'empty'
 * ensure r.text === undefined || result === r.text
 */
function read(r: {text?:string}) { return fallback(r.text); }
`;
const optionalPy = `
from dataclasses import dataclass
from typing import Optional
@dataclass
class Row:
    text: Optional[str]

def fallback(text: Optional[str]) -> str:
    """
    @contract
    ensure result == ('empty' if text is None else text)
    """
    return 'empty' if text is None else text

def read(r: Row) -> str:
    """
    @contract
    ensure r.text is not None or result == 'empty'
    ensure r.text is None or result == r.text
    """
    return fallback(r.text)
`;
for (const [ext, source] of [['ts', optionalTS], ['py', optionalPy]]) {
  test(ext + ' selects both input certificates for a forwarded optional field', async () => {
    const rows = await analyze(source, 'options.' + ext);
    proved(rows('fallback'));
    proved(rows('read'));
    const mutant = source.replace('fallback(r.text)', ext === 'ts' ? 'fallback(undefined)' : 'fallback(None)');
    const broken = (await analyze(mutant, 'options.' + ext))('read');
    assert.ok(broken.some(r => r.policy_result === 'violated' && r.counterexample));
  });
}

for (const [ext, helper, caller, contract] of [
  ['ts', 'function empty(): string[] {return [];}', `
/** @contract
 * ensure result === 0
 */
function count() { return empty().length; }
`, '/** @contract\n * ensure result.length === 0\n */\n'],
  ['py', 'def empty() -> list[str]:\n    return []', `
def count() -> int:
    """
    @contract
    ensure result == 0
    """
    return len(empty())
`, '    """\n    @contract\n    ensure len(result) == 0\n    """\n'],
]) {
  test(ext + ' distinguishes an unconstrained return length from a runtime counterexample', async () => {
    const rows = await analyze(helper + '\n' + caller, 'length.' + ext);
    const missing = rows('count').find(r => r.policy_result === 'violated');
    assert.match(missing?.stop_reason ?? '', /^Missing call guarantee\./);
    assert.equal(missing.counterexample, null);
    const certified = ext === 'ts' ? contract + helper : helper.replace('    return', contract + '    return');
    proved((await analyze(certified + '\n' + caller, 'length.' + ext))('count'));
  });
}

const someTS = `
/** @contract
 * ensure xs.length !== 0 || result === false
 */
function contains(xs: string[]) {return xs.some(x => x === 'hit');}
/** @contract
 * require xs.length === 0
 * ensure result === false
 */
function empty(xs: string[]) {return contains(xs);}
/** @contract
 * ensure result === false
 */
function arbitrary(xs: string[]) {return contains(xs);}
`;
const somePy = `
def contains(xs: list[str]) -> bool:
    """
    @contract
    ensure len(xs) != 0 or result == False
    """
    return any(x == 'hit' for x in xs)

def empty(xs: list[str]) -> bool:
    """
    @contract
    require len(xs) == 0
    ensure result == False
    """
    return contains(xs)

def arbitrary(xs: list[str]) -> bool:
    """
    @contract
    ensure result == False
    """
    return contains(xs)
`;
for (const [ext, source] of [['ts', someTS], ['py', somePy]]) {
  test(ext + ' propagates collection-length guards and keeps unbounded nonempty inputs open', async () => {
    const rows = await analyze(source, 'guards.' + ext);
    proved(rows('empty'));
    assert.ok(rows('arbitrary').some(r => r.coverage_gaps.some(
      gap => gap === 'Incomplete call summary for guards.' + ext + '::contains',
    )));
    const mutant = source.replace('return contains(xs)', ext === 'ts' ? 'return !contains(xs)' : 'return not contains(xs)');
    const broken = (await analyze(mutant, 'guards.' + ext))('empty');
    assert.ok(broken.some(r => r.policy_result === 'violated' && r.counterexample?.result === true));
  });
}

const recursiveTS = `
interface Tree { label?: string, children?: Tree[] }
/** @contract
 * ensure result === items.length
 */
function count(items: Tree[]) { return items.length; }
/** @contract
 * ensure result === 1
 */
function packed(tree: Tree) { return count([tree]); }
/** @contract
 * ensure result === text
 */
function echo(text: string) { return text; }
/** @contract
 * require tree.label !== undefined
 * ensure result === tree.label
 */
function checked(tree: Tree) { return echo(tree.label!); }
/** @contract
 * ensure result === tree.label
 */
function unchecked(tree: Tree) { return echo(tree.label!); }
`;
const recursivePy = `
from dataclasses import dataclass
from typing import Optional

@dataclass
class Tree:
    label: Optional[str]
    children: Optional[list['Tree']]

def count(items: list[Tree]) -> int:
    """
    @contract
    ensure result == len(items)
    """
    return len(items)

def packed(tree: Tree) -> int:
    """
    @contract
    ensure result == 1
    """
    return count([tree])

def echo(text: str) -> str:
    """
    @contract
    ensure result == text
    """
    return text

def checked(tree: Tree) -> str:
    """
    @contract
    require tree.label is not None
    ensure result == tree.label
    """
    return echo(tree.label)

def unchecked(tree: Tree) -> str:
    """
    @contract
    ensure result == tree.label
    """
    return echo(tree.label)
`;
for (const [ext, source] of [['ts', recursiveTS], ['py', recursivePy]]) {
  test(ext + ' retains recursive record types in a collection and narrows a scalar call argument', async () => {
    const rows = await analyze(source, 'recursive.' + ext);
    proved(rows('packed'));
    proved(rows('checked'));
    assert.ok(rows('unchecked').some(r => r.coverage_gaps.some(
      gap => gap === 'Unverified argument type at call to recursive.' + ext + '::echo',
    )));
  });
}

test('Python fromkeys consumes generator keys in order and hashes each before requesting the next', async () => {
  const rows = await analyze(`
def ordered() -> str:
    """
    @contract
    ensure result == 'first/last'
    """
    return '/'.join(dict.fromkeys(key for key in ['first','last','first']))

def early() -> str:
    """
    @contract
    ensure result == 'unhashable'
    """
    try:
        dict.fromkeys([] if n == 0 else 1 // 0 for n in [0,1])
    except TypeError:
        return 'unhashable'
    except ZeroDivisionError:
        return 'out of order'
    return 'unexpected'
`, 'keys.py');
  proved(rows('ordered'));
  proved(rows('early'));
});

const resultTS = `
/** @contract
 * ensure result.length === 0
 */
function fresh(): string[] { return []; }
/** @contract
 * ensure result.label === label
 * ensure result.values.length === 0
 */
function make(label: string): unknown { return {label, values:fresh()}; }
/** @contract
 * ensure result === label
 */
function labelOf(label: string) { return (make(label) as {label:string}).label; }
/** @contract
 * ensure result === 0
 */
function lengthOf(label: string) {return (make(label) as {values:string[]}).values.length;}
`;
const resultPy = `
def fresh() -> list[str]:
    """
    @contract
    ensure len(result) == 0
    """
    return []

def make(label: str):
    """
    @contract
    ensure result['label'] == label
    ensure len(result['values']) == 0
    """
    return {'label':label,'values':fresh()}

def labelOf(label: str) -> str:
    """
    @contract
    ensure result == label
    """
    return make(label)['label']

def lengthOf(label: str) -> int:
    """
    @contract
    ensure result == 0
    """
    return len(make(label)['values'])
`;
for (const [ext, source] of [['ts', resultTS], ['py', resultPy]]) {
  test(ext + ' imports field guarantees for a fresh literal returned without a declared shape', async () => {
    const rows = await analyze(source, 'fields.' + ext);
    for (const name of ['labelOf', 'lengthOf']) {
      proved(rows(name));
      assert.ok(rows(name).some(r => r.dependencies.length > 0));
    }
    const changed = ext === 'ts' ? source.replace("return [];", "return ['x'];")
      : source.replace("return []", "return ['x']");
    const broken = await analyze(changed, 'fields.' + ext);
    assert.ok(broken('fresh').some(r => r.policy_result === 'violated' && r.counterexample));
    assert.ok(broken('lengthOf').every(r => r.policy_result !== 'satisfied'));
  });
}

const mappingTS = `
/** @contract
 * ensure result === true
 */
function accept(rows: Map<string, number>) { return true; }
/** @contract
 * ensure result === true
 */
function valid() { return accept(new Map([['a',1]])); }
/** @contract
 * ensure result === true
 */
function wrong() { return accept(new Map([['a','bad']]) as unknown as Map<string,number>); }
`;
const mappingPy = `
def accept(rows: dict[str,int]) -> bool:
    """
    @contract
    ensure result == True
    """
    return True

def valid() -> bool:
    """
    @contract
    ensure result == True
    """
    return accept({'a':1})

def wrong() -> bool:
    """
    @contract
    ensure result == True
    """
    return accept({'a':'bad'})
`;
for (const [ext, source] of [['ts', mappingTS], ['py', mappingPy]]) {
  test(ext + ' checks both key and value domains of a local mapping before using a certificate', async () => {
    const rows = await analyze(source, 'maps.' + ext);
    proved(rows('valid'));
    assert.ok(rows('wrong').some(r => r.coverage_gaps.some(
      gap => gap === 'Unverified argument type at call to maps.' + ext + '::accept',
    )));
  });
}

for (const [ext, source] of [
  ['ts', `
/** @contract
 * ensure result === xs.length
 */
function size(xs: string[]) {return [...xs].length;}
/** @contract
 * require xs.length === 0
 * ensure result === 0
 */
function forward(xs: string[]) {return size(xs);}
/** @contract
 * ensure result === 0
 */
function local() {return size([]);}
`],
  ['py', `
def size(xs: list[str]) -> int:
    """
    @contract
    ensure result == len(xs)
    """
    return len([*xs])

def forward(xs: list[str]) -> int:
    """
    @contract
    require len(xs) == 0
    ensure result == 0
    """
    return size(xs)

def local() -> int:
    """
    @contract
    ensure result == 0
    """
    return size([])
`],
]) {
  test(ext + ' keeps a custom iterator gap separate from a certified ordinary return', async () => {
    const rows = await analyze(source, 'iteration.' + ext);
    const forward = rows('forward');
    assert.ok(forward.some(r => r.policy_result === 'satisfied' && r.completion));
    assert.ok(forward.some(r => r.policy_result === 'unknown' && r.coverage_trace?.some(
      frame => frame.reason === 'Copying a sequence may invoke custom iteration or indexed access',
    )));
    assert.ok(forward.every(r => r.policy_result !== 'violated'));
    proved(rows('local'));
  });
}
