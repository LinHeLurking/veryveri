import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import ts from 'typescript';
import { analyze, proved } from './helpers/analysis.mjs';

const values = readFileSync(new URL('../src/function/values.ts', import.meta.url), 'utf8');
const start = values.indexOf('export function writePath(');
const prefix = values
  .slice(values.indexOf('const keys =', start), values.indexOf('if (!keys.length)', start))
  .trim();
const pyPrefix = "keys=target.split('.')\n    name=keys.pop()";

for (const py of [false, true])
  test(
    'archived 8b9e5a4 writes split the final field from the parent path in ' + (py ? 'Python' : 'TypeScript'),
    async () => {
      const source = py
        ? `def restore(target:str):
    """@contract
    ensure result == target
    """
    ${pyPrefix}
    if not keys: return name
    return '.'.join(keys)+'.'+name
def witness(target:str):
    """@contract
    require target == 'row..leaf'
    ensure result[0] != 'row.'
    """
    ${pyPrefix}
    return ['.'.join(keys),name]`
        : `/** @contract
 * ensure result === target
 */
function restore(target:string){${prefix}
  if(!keys.length) return name;
  return keys.join('.')+'.'+name;
}
/** @contract
 * require target === 'row..leaf'
 * ensure result[0] !== 'row.'
 */
function witness(target:string){${prefix} return [keys.join('.'),name];}`;
      const of = await analyze(source, py ? 'write.py' : 'write.ts');
      proved(of('restore'));
      const bad = of('witness').find((r) => r.counterexample)?.counterexample;
      assert.ok(bad, JSON.stringify(of('witness').map((r) => r.coverage_gaps)));
      const target = JSON.stringify(bad.inputs.target);
      const host = py
        ? JSON.parse(
            execFileSync('python3', ['-I', '-'], {
              encoding: 'utf8',
              input: source + '\nimport json\nprint(json.dumps(witness(' + target + ')))',
            }),
          )
        : JSON.parse(
            vm.runInNewContext(
              ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText +
                '\nJSON.stringify(witness(' +
                target +
                '))',
            ),
          );
      assert.deepEqual(host, ['row.', 'leaf']);
      assert.deepEqual(host, bad.result);
    },
  );

for (const py of [false, true])
  test(
    'array identity, nested aliases and empty-pop exits in ' + (py ? 'Python' : 'TypeScript'),
    async () => {
      const source = py
        ? `def aliases():
    """@contract
    ensure result == True
    """
    xs=['a','b']
    alias=xs
    box={'parts':xs}
    nested=[xs]
    last=alias.pop()
    return last=='b' and len(xs)==1 and len(box['parts'])==1 and len(nested[0])==1
def copied(target:str):
    """@contract
    ensure result == True
    """
    xs=target.split('.')
    copy=list(xs)
    copy.pop()
    return len(xs)==len(copy)+1
def empty():
    """@contract
    ensure result == True
    """
    xs=[]
    try: xs.pop()
    except IndexError: return len(xs)==0
    return False
def live():
    """@contract
    ensure result == True
    """
    xs=['a','b']
    for x in xs: xs.pop()
    return len(xs)==1
def external(xs:list[str]):
    """@contract
    ensure isinstance(result,str)
    """
    return xs.pop()`
        : `/** @contract
 * ensure result === true
 */
function aliases(){const xs=['a','b'];const alias=xs;const box={parts:xs};const nested=[xs];
 const last=alias.pop(); return last==='b' && xs.length===1 && box.parts.length===1 && nested[0].length===1;}
/** @contract
 * ensure result === true
 */
function copied(target:string){const xs=target.split('.');const copy=Array.from(xs);copy.pop(); return xs.length===copy.length+1;}
/** @contract
 * ensure result === true
 */
function empty(){const xs:string[]=[];return xs.pop()===undefined && xs.length===0;}
/** @contract
 * ensure result === true
 */
function live(){const xs=['a','b'];for(const x of xs) xs.pop();return xs.length===1;}
/** @contract
 * ensure typeof result === 'string'
 */
function external(xs:string[]){return xs.pop();}
/** @contract
 * ensure result === true
 */
function sparse(){const xs=['x',,];return xs.pop()===undefined && xs.length===1;}`;
      const of = await analyze(source, py ? 'pop.py' : 'pop.ts');
      for (const name of ['aliases', 'copied', 'empty', ...(py ? [] : ['sparse'])]) proved(of(name));
      assert.ok(of('live').some((r) => r.coverage_gaps.some((g) => g.includes('iterator'))));
      assert.ok(
        of('external').some((r) =>
          r.coverage_gaps.some((g) => g.includes('caller-owned or custom sequence')),
        ),
      );
    },
  );

test('Python positional pop validates the index before checking for an empty sequence', async () => {
  const of = await analyze(
    `def bounds(i:int):
    """@contract
    require i == -2
    ensure result == 'y:xz'
    """
    xs=['x','y','z']
    value=xs.pop(i)
    return value+':'+''.join(xs)
def overflow():
    """@contract
    ensure result == True
    """
    xs=[]
    try: xs.pop(99999999999999999999999)
    except OverflowError: return len(xs)==0
    return False
def invalid():
    """@contract
    ensure result == True
    """
    xs=[]
    try: xs.pop(0.5)
    except TypeError: return len(xs)==0
    return False
def before():
    """@contract
    ensure result == True
    """
    xs=[10,2,0]
    v=xs.pop(xs.pop())
    return v==10 and xs[0]==2 and len(xs)==1
def interior(s:str,i:int):
    """@contract
    ensure isinstance(result,str)
    """
    try: return s.split('.').pop(i)
    except IndexError: return ''
    except OverflowError: return ''`,
    'positional.py',
  );
  for (const name of ['bounds', 'overflow', 'invalid', 'before', 'interior']) proved(of(name));
});

test('removed interior fields from overlapping splits remain observable through an alias', async () => {
  const source = `def edited(target:str,index:int):
    """@contract
    require target == 'aaaaa' and index == 1
    ensure result[2] != 'aaa'
    """
    xs=target.split('aa')
    alias=xs
    value=alias.pop(index)
    return [value,xs[-1],'aa'.join(xs)]`;
  const of = await analyze(source, 'overlap.py');
  assert.ok(of('edited').every(r=>!r.coverage_gaps.length));
  const bad = of('edited').find((r) => r.counterexample)?.counterexample;
  assert.ok(bad, JSON.stringify(of('edited').map((r) => r.coverage_gaps)));
  const { target, index } = bad.inputs;
  const original = JSON.parse(
    execFileSync('python3', ['-I', '-'], {
      input:
        source + '\nimport json\nprint(json.dumps(edited(' + JSON.stringify(target) + ',' + index + ')))',
      encoding: 'utf8',
    }),
  );
  const xs = target.split('aa'),
    [removed] = xs.splice(index, 1);
  assert.deepEqual(original, [removed, xs.at(-1), xs.join('aa')]);
  assert.deepEqual(bad.result, original);
});
