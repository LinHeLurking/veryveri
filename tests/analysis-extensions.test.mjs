import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyze, proved } from './helpers/analysis.mjs';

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
