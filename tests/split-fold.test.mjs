import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import ts from 'typescript';
import test from 'node:test';
import { analyze } from './helpers/analysis.mjs';

const guards = readFileSync(new URL('../src/function/guards.ts', import.meta.url), 'utf8');
const variable = guards
  .slice(guards.indexOf('export function variable('), guards.indexOf('export function display('))
  .trim()
  .replace('export function', 'function');
const declarations = 'type Expr={op:string;value:string;args:Expr[];loc:{line:number}};';
const pyPrelude = `from functools import reduce
from dataclasses import dataclass, asdict
@dataclass(frozen=True)
class Loc:
    line:int
`;
const python = `def variable(path:str, loc:Loc):
    {contract}
    root,*rest=path.split('.')
    return reduce(lambda base,value:{'op':'field','value':value,'args':[base],'loc':loc},rest,{'op':'var','value':root,'args':[],'loc':loc})`;
const path = 'root..two.three.four.five.tail.';
const asSource = (py, name, condition, out) =>
  py
    ? python
        .replace('def variable', 'def ' + name)
        .replace(
          '{contract}',
          '"""@contract\n    ' +
            (condition ? 'require ' + condition + '\n    ' : '') +
            'ensure ' +
            out +
            '\n    """',
        )
    : '/** @contract\n' +
      (condition ? ' * require ' + condition + '\n' : '') +
      ' * ensure ' +
      out +
      '\n */\n' +
      variable.replace('function variable', 'function ' + name);
for (const py of [false, true])
  test('archived 710a529 path split and structural fold in ' + (py ? 'Python' : 'TypeScript'), async () => {
    const attr = (k) => (py ? '["' + k + '"]' : '.' + k);
    const at = 'result' + attr('args') + '[0]';
    const value = 'result' + attr('value'),
      kind = 'result' + attr('op');
    const literal = JSON.stringify(path);
    const source =
      (py ? pyPrelude : declarations + '\n') +
      asSource(
        py,
        'kinds',
        '',
        py ? kind + " == 'var' or " + kind + " == 'field'" : kind + " === 'var' || " + kind + " === 'field'",
      ) +
      '\n' +
      asSource(
        py,
        'deep',
        'path ' + (py ? '==' : '===') + ' ' + literal,
        at + attr('value') + (py ? " == 'tail'" : " === 'tail'"),
      ) +
      '\n' +
      asSource(
        py,
        'mutant',
        'path ' + (py ? '==' : '===') + ' ' + literal,
        value + (py ? " != ''" : " !== ''"),
      );
    const input = source;
    const of = await analyze(input, py ? 'guards.py' : 'guards.ts');
    for (const name of ['kinds', 'deep']) {
      const rows = of(name);
      assert.ok(
        rows.length && rows.every((r) => r.completion && r.policy_result === 'satisfied'),
        JSON.stringify(rows.map((r) => [r.stop_reason, r.coverage_gaps])),
      );
    }
    const bad = of('mutant').find((r) => r.counterexample)?.counterexample;
    assert.ok(bad, JSON.stringify(of('mutant').map((r) => r.coverage_gaps)));
    assert.equal(bad.inputs.path, path);
    const args = JSON.stringify([bad.inputs.path, bad.inputs.loc]);
    const actual = py
      ? JSON.parse(
          execFileSync('python3', ['-I', '-'], {
            input:
              input +
              '\nimport json\npath,loc=json.loads(' +
              JSON.stringify(args) +
              ')\nprint(json.dumps(mutant(path,Loc(**loc)),default=asdict))',
            encoding: 'utf8',
          }),
        )
      : JSON.parse(
          vm.runInNewContext(
            ts.transpileModule(input, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText +
              '\nJSON.stringify(mutant(...' +
              args +
              '))',
          ),
        );
    assert.deepEqual(bad.result, actual);
    const nodes = [];
    for (let cursor = actual; cursor; cursor = cursor.args[0]) nodes.unshift(cursor.value);
    assert.deepEqual(nodes, path.split('.'));
  });

for (const py of [false, true])
  test(
    'symbolic split and rejoin preserves empty and overlapping fields in ' + (py ? 'Python' : 'TypeScript'),
    async () => {
      const source = py
        ? `def joined(s:str):
    """@contract
    ensure result == s
    """
    return 'aa'.join(s.split('aa'))
def impossible(s:str):
    """@contract
    require s == 'aaaa'
    ensure result != 3
    """
    return len(s.split('aa'))
def invalid(s:str):
    """@contract
    ensure result == True
    """
    try: s.split('')
    except ValueError: return True
    return False`
        : `/** @contract
 * ensure result === s
 */
function joined(s:string){return s.split('aa').join('aa');}
 /** @contract
 * require s === 'aaaa'
 * ensure result !== 3
 */
function impossible(s:string){return s.split('aa').length;}
/** @contract
 * ensure result === s
 */
function units(s:string){return s.split('').join('');}`;
      const of = await analyze(source, py ? 'split.py' : 'split.ts');
      for (const name of ['joined', py ? 'invalid' : 'units']) {
        const rows = of(name);
        assert.ok(
          rows.length && rows.every((r) => r.completion && r.policy_result === 'satisfied'),
          JSON.stringify(rows),
        );
      }
      const bad = of('impossible').find((r) => r.counterexample)?.counterexample;
      assert.equal(bad?.inputs.s, 'aaaa');
      assert.equal(bad.result, 3);
    },
  );

for (const py of [false, true])
  test(
    'non-structural reducers preserve order and disclose unbounded work in ' + (py ? 'Python' : 'TypeScript'),
    async () => {
      const source = py
        ? `from functools import reduce
def concatenate(path:str):
    """@contract
    require path == 'a..b'
    ensure result == 'ab'
    """
    return reduce(lambda acc,val:acc+val,path.split('.'),'')
def arbitrary(path:str):
    """@contract
    ensure isinstance(result,str)
    """
    return reduce(lambda acc,val:acc+val+acc,path.split('.'),'')
def positions():
    """@contract
    ensure result == 2
    """
    return reduce(lambda acc,i:acc+i,[0,2],0)`
        : `/** @contract
 * require path === 'a..b'
 * ensure result === 'ab'
 */
function concatenate(path:string){return path.split('.').reduce((acc,val)=>acc+val,'');}
 /** @contract
 * ensure typeof result === 'string'
 */
function arbitrary(path:string){return path.split('.').reduce((acc,val)=>acc+val+acc,'');}
 /** @contract
 * ensure result === 2
 */
function positions(){return ['first',,'last'].reduce((acc,val,i)=>acc+i,0);}`;
      const of = await analyze(source, py ? 'ordered.py' : 'ordered.ts');
      for (const name of ['concatenate', 'positions']) {
        const rows = of(name);
        assert.ok(
          rows.length && rows.every((r) => r.completion && r.policy_result === 'satisfied'),
          JSON.stringify(rows.map((r) => [r.stop_reason, r.coverage_gaps])),
        );
      }
      const partial = of('arbitrary');
      assert.ok(partial.some((r) => r.policy_result === 'satisfied'));
      assert.deepEqual(
        [...new Set(partial.flatMap((r) => r.coverage_gaps))],
        ['Fold over a longer sequence needs an inductive accumulator model'],
      );
    },
  );

for (const py of [false, true])
  test(
    'replacing split delimiters consumes non-overlapping matches in ' + (py ? 'Python' : 'TypeScript'),
    async () => {
      const of = await analyze(
        py
          ? `def replaced(s:str,sep:str):
    """@contract
    require s == 'aabaabaa' and sep == '|'
    ensure result == '|b|b|'
    """
    return sep.join(s.split('aa'))`
          : `/** @contract
 * require s === 'aabaabaa' && sep === '|'
 * ensure result === '|b|b|'
 */
function replaced(s:string,sep:string){return s.split('aa').join(sep);}`,
        py ? 'replace.py' : 'replace.ts',
      );
      const rows = of('replaced');
      assert.ok(
        rows.length && rows.every((r) => r.completion && r.policy_result === 'satisfied'),
        JSON.stringify(rows.map((r) => [r.stop_reason, r.coverage_gaps])),
      );
    },
  );

test('deep fold witnesses retain the template, source span and captured location', async () => {
  const long = 'x.'.repeat(136) + 'leaf';
  const source =
    declarations +
    '\n' +
    asSource(false, 'long', 'path === ' + JSON.stringify(long), "result.value !== 'leaf'");
  const of = await analyze(source);
  const bad = of('long').find((r) => r.counterexample)?.counterexample;
  assert.ok(bad, JSON.stringify(of('long').map((r) => r.coverage_gaps)));
  const description = bad.result.args[0].fold;
  let subtree = description.seed;
  const pieces = description.input
    .split(description.separator)
    .slice(description.start, description.start + description.length);
  for (const item of pieces) {
    const node = structuredClone(description.template);
    for (const slot of description.slots) {
      const parent = slot.path.slice(0, -1).reduce((v, k) => v[k], node);
      parent[slot.path.at(-1)] = slot.source === 'item' ? item : subtree;
    }
    subtree = node;
  }
  const original = JSON.parse(
    vm.runInNewContext(
      ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText +
        '\nJSON.stringify(long(...' +
        JSON.stringify([bad.inputs.path, bad.inputs.loc]) +
        '))',
    ),
  );
  assert.deepEqual({ ...bad.result, args: [subtree] }, original);
});
