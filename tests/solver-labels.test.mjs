import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {analyze, proved} from './helpers/analysis.mjs';

const archive = JSON.parse(readFileSync(new URL('./fixtures/unknowns/solver-labels.json',import.meta.url)));
const [arity, stageWithArtifact, stageOnly] = archive;
const tsSource = `
/** @contract
 * ensure result === (model.length === labels.size)
 */
function modelArity(model:(string|unknown[])[], labels:Map<string,string>) {
  if (model.length !== labels.size) return false;
  return true;
}
/** @contract
 * ensure result === 'model:' + artifact
 */
function stageWithArtifact(labels:Map<string,string>, artifact:string) {
  return (labels ? 'model:' : 'check:') + artifact;
}
/** @contract
 * ensure result === 'model'
 */
function stageOnly(labels:Map<string,string>, artifact:undefined) {
  return labels ? 'model' : 'check';
}
/** @contract
 * ensure result === true
 */
function lookupAgrees(labels: Map<string,string>, key:string) {
  return labels.has(key) === (labels.get(key) !== undefined);
}
/** @contract
 * ensure result === true
 */
function missingLabel(labels: Map<string,string>, key:string) {
  return !labels.has(key);
}
`;
const pySource = `
def modelArity(model:list[str|list], labels:dict[str,str]):
    """
    @contract
    ensure result == (len(model) == len(labels))
    """
    if len(model) != len(labels):
        return False
    return True

def stageWithArtifact(labels:dict[str,str], artifact:str):
    """
    @contract
    ensure result == 'model:' + artifact
    """
    return ('model:' if labels is not None else 'check:') + artifact

def stageOnly(labels:dict[str,str], artifact:None):
    """
    @contract
    ensure result == 'model'
    """
    return 'model' if labels is not None else 'check'

def lookupAgrees(labels:dict[str,str], key:str):
    """
    @contract
    ensure result == True
    """
    return (key in labels) == (labels.get(key) is not None)

def missingLabel(labels:dict[str,str], key:str):
    """
    @contract
    ensure result == True
    """
    return key not in labels
`;

for (const py of [false,true]) test((py ? 'Python' : 'TypeScript') + ' verifies solver label maps', async t => {
  const observed = py ? JSON.parse(execFileSync('python3',['-I','-'],{encoding:'utf8',input:pySource+`
import json
class Custom(dict):
    def __len__(self): return 0
    def get(self,key): return None
empty,one,custom = {}, {'v':'x'}, Custom(v='x')
print(json.dumps([modelArity([],empty),modelArity(['v'],one),modelArity([],one),modelArity(['v'],custom),
                  stageWithArtifact(empty,'smt'),stageOnly(empty,None), lookupAgrees(one,'v'),lookupAgrees(one,'missing'),lookupAgrees(custom,'v')]))
`})) : JSON.parse(vm.runInNewContext(ts.transpileModule(tsSource + `
class Custom extends Map { get size() {return 0} get(k){return undefined} }
const empty=new Map(),one=new Map([['v','x']]),custom=new Custom([['v','x']]);
JSON.stringify([modelArity([],empty),modelArity(['v'],one),modelArity([],one),modelArity(['v'],custom),
                stageWithArtifact(empty,'smt'),stageOnly(empty,undefined),lookupAgrees(one,'v'),lookupAgrees(one,'missing'),lookupAgrees(custom,'v')]);
`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText));
  assert.deepEqual(observed,[true,true,false,false,'model:smt','model',true,true,false]);
  const rows = await analyze(py ? pySource : tsSource, py ? 'labels.py' : 'labels.ts');
  function partial(name, expected) {
    const evidence = rows(name);
    const diagnostic = JSON.stringify(evidence.map(r => [r.policy_result,r.coverage_gaps,r.path_condition]));
    assert.ok(evidence.some(row => row.policy_result === 'satisfied' && row.completion), diagnostic);
    const unknown = evidence.filter(row => row.policy_result !== 'satisfied');
    assert.ok(unknown.length && unknown.every(row => row.policy_result === 'unknown' && row.counterexample === null &&
        row.coverage_gaps.length && row.coverage_gaps.every(gap => gap === expected)), diagnostic);
  }
  await t.test(arity.id, () => partial('modelArity', py ? 'Dictionary length outside the built-in dict model (custom keys or length)'
    : 'Map size may invoke a custom getter or proxy trap'));
  await t.test(stageWithArtifact.id, () => proved(rows('stageWithArtifact')));
  await t.test(stageOnly.id, () => proved(rows('stageOnly')));
  await t.test('key membership agrees with a defined label in ordinary maps', () => partial('lookupAgrees',py ?
    'Dictionary lookup may invoke a getter, proxy trap or custom mapping protocol' : 'Map lookup may invoke a custom method or proxy trap'));
  await t.test('a missing-label assertion gives a replayable map entry', () => {
    const row = rows('missingLabel').find(row => row.policy_result === 'violated');
    assert.ok(row?.counterexample);
    const {labels,key} = row.counterexample.inputs;
    const present = py ? Object.hasOwn(labels,key) : new Map(labels.entries).has(key);
    assert.ok(present);
    assert.equal(row.counterexample.result,false);
  });
});

test('Map entries and JavaScript object properties have different lookup rules', async () => {
  const source = `
/** @contract
 * ensure result === 'entry'
 */
function namedProperty(labels:Map<string,string>) {
  return (labels as any)['key'];
}
/** @contract
 * ensure result === false
 */
function callableMap(labels:Map<string,string>) {
  return typeof labels === 'function';
}
`;
  const observed = vm.runInNewContext(ts.transpileModule(source + `
const map=new Map([['key','entry']]);
const mapLike=new Proxy(function(){},{get(target,key){
  if (key === 'set') return (k,v) => {map.set(k,v); return mapLike};
  const value=map[key]; return typeof value === 'function' ? value.bind(map) : value;
}});
JSON.stringify([namedProperty(map) === undefined, callableMap(mapLike)]);
`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText);
  assert.deepEqual(JSON.parse(observed),[true,true]);
  const rows = await analyze(source,'native_property.ts');
  for (const name of ['namedProperty','callableMap']) {
    const paths=rows(name);
    assert.ok(paths.length && paths.every(r => r.policy_result === 'unknown' && r.coverage_gaps.length && !r.counterexample));
  }
});

for (const py of [false,true]) test((py ? 'Python' : 'TypeScript') + ' reads the map method before evaluating a failing key', async () => {
  const source = py ? `
def fail() -> str:
    raise ValueError('key')

def read(labels:dict[str,str]):
    """
    @contract
    ensure result == 'none'
    """
    return labels.get(fail())
` : `
function fail(): string {throw new Error('key')}
/** @contract
 * ensure result === 'none'
 */
function read(labels:Map<string,string>) {
  return labels.get(fail());
}
`;
  const observed = py ? JSON.parse(execFileSync('python3',['-I','-'],{encoding:'utf8',input:source+`
import json
class Custom(dict):
    def __getattribute__(self,key):
        if key == 'get': raise ValueError('method')
        return super().__getattribute__(key)
def try_read(mapping):
    try: read(mapping)
    except ValueError as error: return str(error)
print(json.dumps([try_read({}),try_read(Custom())]))
`})) : JSON.parse(vm.runInNewContext(ts.transpileModule(source + `
function tryRead(m){try{read(m)}catch(error){return error.message}}
const custom=new Proxy(new Map(),{get(){throw Error('method')}});
JSON.stringify([tryRead(new Map()),tryRead(custom)]);
`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText));
  assert.deepEqual(observed,['key','method']);
  const rows = await analyze(source,py ? 'method_order.py' : 'method_order.ts');
  const expected = py ? 'Dictionary lookup may invoke a getter, proxy trap or custom mapping protocol' : 'Map lookup may invoke a custom method or proxy trap';
  assert.ok(rows('read').some(row => row.policy_result === 'unknown' && row.coverage_gaps.includes(expected)));
});
