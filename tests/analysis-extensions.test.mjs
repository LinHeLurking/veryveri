import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { defaults } from '../dist/config.js';
import { finalizeEvidence } from '../dist/evidence/index.js';
import { extract } from '../dist/frontends/index.js';
import { analyzeFunctions } from '../dist/function/index.js';

async function analyze(source, file = 'case.ts', options = {}) {
  const sources = new Map([[file, source]]);
  const config = { ...defaults, ...options };
  const ctx = { sources, config, artifact: (name) => name };
  const rows = finalizeEvidence(await analyzeFunctions(extract([file], sources), ctx), config);
  return (name, judgment = 'normal_postcondition') =>
    rows.filter((r) => r.symbol === file + '::' + name && r.judgment === judgment);
}
function proved(rows) {
  assert.ok(
    rows.length && rows.every((r) => r.completion && r.policy_result === 'satisfied'),
    JSON.stringify(rows.map((r) => [r.predicate, r.coverage_gaps, r.counterexample])),
  );
}
test('production and/tuple/not/opposite contracts and a wrong separator', async () => {
  const source = readFileSync('src/function/calls.ts', 'utf8');
  const fn = source.slice(
    source.indexOf('/** @contract\n * verify: bounded_proved\n * bounds: terms.length'),
    source.indexOf('function bounded('),
  );
  const correct = await analyze(fn);
  proved(correct('and'));
  proved(correct('not'));
  assert.deepEqual(
    correct('and').map((r) => r.bounds['terms.length']),
    [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
    ],
  );
  const broken = await analyze(fn.replace("terms.join(' ')}", "terms.join(',')}"));
  const witness = broken('and').find((r) => r.policy_result === 'violated');
  assert.equal(witness.counterexample.inputs.terms.length, 2);
  const terms = witness.counterexample.inputs.terms;
  assert.equal(witness.counterexample.result, '(and ' + terms.join(',') + ')');
  const tuple = readFileSync('src/machine/tlc.ts', 'utf8');
  const flow = readFileSync('src/function/flow.ts', 'utf8');
  proved(
    (await analyze(tuple.slice(tuple.indexOf('/** @contract'), tuple.indexOf('const tlaValue'))))('tuple'),
  );
  proved(
    (await analyze(flow.slice(flow.indexOf('/** @contract'), flow.indexOf('function negate'))))('opposite'),
  );
});
test('optional, tagged union, Float64, pure array callbacks, Map/Set alias and ordered loop exits', async () => {
  const of = await analyze(`
/** @contract
 * ensure result === (typeof x === 'string' ? x : 'fallback')
 */
function optional(x?:string){return x ?? 'fallback';}
/** @contract
 * ensure result === (x.tag === 'a' ? x.left : x.right)
 */
function tag(x:{tag:'a',left:string}|{tag:'b',right:string}){if(x.tag==='a')return x.left;return x.right;}
/** @contract
 * ensure result === true
 */
function nan(x:number){return x===x;}
/** @contract
 * ensure result === x
 */
function cached(x:string){const m=new Map<string,string>(); const alias=m;alias.set(x,x);return m.get(x);}
/** @contract
 * ensure result === true
 */
function seen(x:string){const set=new Set<string>();const alias=set;alias.add(x);return set.has(x);}
/** @contract
 * verify: bounded_proved
 * bounds: xs.length=0..3
 * ensure result === xs.some(x=>x === 'stop')
 */
function loop(xs:string[]){for(const x of xs){if(x==='stop')return true;}return false;}
/** @contract
 * ensure result === x
 */
function callbacks(x:string){return [x].map(v=>v+'!').filter(v=>true).every(v=>v===x+'!') ? x : '';}
`);
  for (const name of ['optional', 'tag', 'cached', 'seen', 'loop', 'callbacks']) proved(of(name));
  assert.equal(of('nan').find((r) => r.counterexample)?.counterexample.inputs.x, 'NaN');
});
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
test('await propagates a settled value or rejection, unmodeled external calls stay visible', async () => {
  const of = await analyze(`
/** @contract
 * ensure result === x
 */
async function identity(x:string) {return await Promise.resolve(x);}
/** @contract
 * ensure result === x
 */
async function use(x:string) {return await identity(x);}
/** @contract
 * ensure result === 'caught'
 */
async function rejected() {try {return await Promise.reject('reason');}catch{return 'caught';}}
declare function external(x:string):Promise<string>;
/** @contract
 * ensure result === x
 */
async function foreign(x:string) {return await external(x);}
`);
  for (const name of ['identity', 'use', 'rejected']) proved(of(name));
  assert.ok(of('foreign').some((r) => r.coverage_gaps.some((g) => g.includes('external'))));
});
test('the interval validator rejects sparse pairs; restoring every yields a replayable hole', async () => {
  const source = readFileSync('src/config.ts', 'utf8');
  const body = source.slice(source.indexOf('/**'), source.indexOf('export function loadConfig'));
  const good = await analyze(body);
  proved(good('interval'));
  assert.ok(
    good('interval').some(
      (r) =>
        r.applicability === 'normal return on legal inputs' &&
        r.assumptions.some((s) => s.includes('Float64, Float64')),
    ),
  );
  const old = body.replace(
    /!Number\.isSafeInteger\(value\[0\]\)\s*\|\|\s*!Number\.isSafeInteger\(value\[1\]\)/,
    '!value.every(Number.isSafeInteger)',
  );
  const bad = await analyze(old);
  const witness = bad('interval').find((r) =>
    r.counterexample?.inputs.value.every((v) => v?.type === 'hole'),
  );
  assert.ok(witness);
  const sparse = Array(2);
  assert.equal(sparse.every(Number.isSafeInteger), true);
  assert.equal(Number.isSafeInteger(sparse[0]), false);
});
test('a captured Set breaks a recursion cycle; removing the write reaches the depth limit', async () => {
  const source = `
/** @contract
 * ensure result === x
 */
function visit(x:string){
  const seen=new Set<string>();
  function walk(k:string):string {
    if(seen.has(k)) return k;
    seen.add(k);
    return walk(k);
  }
  return walk(x);
}`;
  proved((await analyze(source))('visit'));
  const broken = await analyze(source.replace('seen.add(k);', ''), 'case.ts', { maxDepth: 4 });
  assert.ok(broken('visit').some((r) => r.coverage_gaps.some((g) => g.includes('depth exhausted'))));
});
test('a settled file read has separate success and error outcomes', async () => {
  const of = await analyze(`import {readFile as read} from 'node:fs/promises';
/** @contract
 * ensure result === true
 */
async function readOK(path:string){
  try {const text=await read(path,'utf8');return typeof text==='string';}
  catch {return false;}
}
`);
  const rows = of('readOK');
  assert.ok(rows.some((r) => r.policy_result === 'satisfied'));
  assert.ok(rows.some((r) => r.counterexample?.result === false));
  assert.ok(rows.every((r) => r.assumptions.some((s) => s.includes('fs/promises'))));
});
test('symbolic filter, duplicate collection keys, and instance receiver state', async () => {
  const of = await analyze(`
/** @contract
 * ensure result === (x === 'on' ? 1 : 0)
 */
function selected(x:string){return [x].filter(v=>v==='on').length;}
/** @contract
 * ensure result === x
 */
function lookup(x:string){const m=new Map([['a', 'first'], ['a',x]]);return m.get('a');}
/** @contract
 * ensure result === false
 */
function removed(x:string){const s=new Set([x]);const alias=s;alias.delete(x);return s.has(x);}
class Reader {
  readonly field:string='read';
  read(){return this.field;}
  /** @contract
   * ensure result === this.field
   */
  value(){return this.read();}
}
`);
  for (const name of ['selected', 'lookup', 'removed', 'Reader.value']) proved(of(name));
});
test('compiler node guards retain the kind and Python AST recursion detects wrong spelling', async () => {
  const of = await analyze(`import ts from 'typescript';
/** @contract
 * ensure result === node.text
 */
function name(node:ts.Identifier){return ts.isIdentifier(node) ? node.text : '';}
`);
  proved(of('name'));
  const source = readFileSync('src/frontends/python.py', 'utf8');
  const spelling =
    'import ast\n' + source.slice(source.indexOf('def spelling('), source.indexOf('def scope_nodes('));
  proved((await analyze(spelling, 'astcase.py'))('spelling'));
  const bad = await analyze(
    spelling.replace('return base + "." + node.attr', 'return base + "/" + node.attr'),
    'astcase.py',
  );
  assert.ok(bad('spelling').some((r) => r.policy_result === 'violated' && r.counterexample));
});
test('optional record fields preserve the nullish call path, and fixed tuples keep element types', async () => {
  const of = await analyze(`
declare function foreign():string;
/** @contract
 * ensure result === true
 */
function guarded(v:{x?:string}){const x=v.x ?? foreign();return true;}
/** @contract
 * ensure result === name[1]
 */
function tuple(name:[number,string]){const [k,text]=name;return text;}
`);
  assert.ok(of('guarded').some((r) => r.coverage_gaps.some((g) => g.includes('foreign'))));
  proved(of('tuple'));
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
test('a subprocess timeout can reach the caller and a nonpositive TLC timeout settles without a process', async () => {
  const of = await analyze(
    `import {spawnSync} from 'node:child_process';
/** @contract
 * ensure result !== 'timeout'
 */
function invoke(file:string){
  const p=spawnSync(file,[],{encoding:'utf8',timeout:100});
  if(p.error && p.error.code==='ETIMEDOUT') return 'timeout';
  return 'other';
}`,
  );
  assert.ok(
    of('invoke').some(
      (r) =>
        r.counterexample?.result === 'timeout' &&
        Object.values(r.counterexample.environment ?? {}).includes('ETIMEDOUT') &&
        r.assumptions.some((s) => s.includes('spawnSync')),
    ),
  );
  const file = readFileSync('src/machine/tlc.ts', 'utf8');
  const rows = (await analyze(file))('runTlc');
  assert.ok(
    rows.some((r) => r.policy_result === 'satisfied' && r.applicability === 'normal return on legal inputs'),
  );
  assert.ok(rows.some((r) => r.policy_result === 'unknown'));
});
