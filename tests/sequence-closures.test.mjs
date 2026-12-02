import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {analyze, proved} from './helpers/analysis.mjs';

const archive = JSON.parse(readFileSync(new URL('./fixtures/unknowns/sequence-closures.json', import.meta.url)));
const name = row => 'lookup_' + row.id.slice(6, 13);

function annotation(type, py, schema) {
  if (type.kind === 'Record') {
    const fields = Object.entries(type.fields);
    const name = schema.prefix + '_' + schema.count++;
    if (!py) return '{' + fields.map(([key,v]) =>
      key + (v.kind === 'Option' ? '?' : '') + ': ' + annotation(v, py, schema)).join(', ') + '}';
    const spec = fields.map(([key,v]) => '    ' + key + ': ' + annotation(v, py, schema) +
      (v.kind === 'Option' ? ' = None' : '')).join('\n');
    schema.declarations.push('@dataclass(kw_only=True)\nclass ' + name + ':\n' + spec);
    return name;
  }
  if (type.kind === 'Literal') {
    const choices = type.values.map(v => JSON.stringify(v));
    return py ? 'Literal[' + choices.join(',') + ']' : choices.join('|');
  }
  if (type.kind === 'Seq') {
    const item = annotation(type.items[0], py, schema);
    return py ? 'list[' + item + ']' : 'Array<' + item + '>';
  }
  if (type.kind === 'Union' || type.kind === 'Option') {
    const members = type.items.map(t => annotation(t, py, schema));
    if (type.kind === 'Option') members.push(py ? 'None' : 'undefined');
    return py ? 'Union[' + members.join(',') + ']' : members.join('|');
  }
  const types = {Bool:['boolean','bool'],Float64:['number','float'],Int:['bigint','int'],String:['string','str'],Opaque:['unknown','object']};
  assert.ok(Object.hasOwn(types,type.kind), type.kind);
  return types[type.kind][Number(py)];
}

function source(row, py) {
  const schema = {prefix:'Element_' + row.id.slice(6,13),count:0,declarations:[]};
  const shape = annotation(row.element,py,schema);
  const lookup = name(row);
  if (py) return `
${schema.declarations.join('\n\n')}

def ${lookup}(element: ${shape}, prefix: str, distinct_observed: Callable[[],bool]):
    """
    @contract
    ensure callable(result['slot'])
    ensure callable(result['distinctObserved'])
    ensure result['tag'] == element.kind
    ensure len(result['slots']) == 0
    """
    slots = []
    def slot(position: str):
        for prior in slots:
            if prior['position'] == position:
                return prior
        entry = {'position':position, 'label':prefix + '[' + position + ']', 'tag':element.kind}
        slots.append(entry)
        return entry
    return {'slot':slot, 'slots':slots, 'tag':element.kind, 'distinctObserved':distinct_observed}
`;
  return `
/** @contract
 * ensure typeof result.slot === 'function'
 * ensure typeof result.distinctObserved === 'function'
 * ensure result.tag === element.kind
 * ensure result.slots.length === 0
 */
function ${lookup}(element: ${shape}, prefix: string, distinctObserved: ()=>boolean) {
  const slots: {position:string,label:string,tag:string}[] = [];
  function slot(position:string) {
    const prior=slots.find(s=>s.position===position);
    if (prior) return prior;
    const entry={position,label:prefix+'['+position+']',tag:element.kind};
    slots.push(entry);
    return entry;
  }
  return {slot, slots, tag:element.kind, distinctObserved};
}
`;
}

for (const py of [false, true]) {
  const language = py ? 'Python' : 'TypeScript';
  test(language + ' retains the named lookup function in all eight archived sequence element domains', async t => {
    assert.equal(new Set(archive.examples.map(row => row.id)).size, 8);
    const snippets = archive.examples.map(row => source(row, py));
    const definitions = (py ? 'from dataclasses import dataclass\nfrom typing import Literal,Union,Callable\n' : '') + snippets.join('\n');
    const file = py ? 'closures.py' : 'closures.ts';
    const invocations = archive.examples.map(row => py
      ? name(row) + '(Element_' + row.id.slice(6,13) + '_0(**json.loads(' + JSON.stringify(JSON.stringify(row.input)) + ")), 'args', lambda: True)"
      : name(row) + '(' + JSON.stringify(row.input) + ',"args",()=>true)').join(',\n');
    const observed = py
      ? JSON.parse(execFileSync('python3', ['-I','-'], {encoding:'utf8',input: definitions + `
import json
def check(factory):
    first = factory['slot']('0')
    again = factory['slot']('0')
    second = factory['slot']('1')
    return [first is again, len(factory['slots']), second['label'], first['tag'], factory['distinctObserved']()]
print(json.dumps([check(item) for item in [${invocations}]]))
`}))
      : JSON.parse(vm.runInNewContext(ts.transpileModule(definitions + `
function check(factory) {
  const first=factory.slot('0'), again=factory.slot('0'), second=factory.slot('1');
  return [first===again, factory.slots.length, second.label, first.tag, factory.distinctObserved()];
}
JSON.stringify([${invocations}].map(check));`, {compilerOptions:{target: ts.ScriptTarget.ES2022}}).outputText));
    const rows = await analyze(definitions,file);
    const mutant = definitions.replaceAll(py ? "'slot':slot" : 'return {slot, slots', py ? "'slot':None" : 'return {slot:null, slots');
    const broken = await analyze(mutant,file);
    for (const [i,row] of archive.examples.entries()) await t.test(row.id, () => {
      assert.deepEqual(observed[i], [true,2,'args[1]',row.input.kind,true]);
      proved(rows(name(row)));
      assert.ok(broken(name(row)).some(r => r.policy_result === 'violated' && r.counterexample));
    });
  });
}

const optional = JSON.parse(readFileSync(new URL('./fixtures/unknowns/optional-callables.json', import.meta.url)));
const tagTypes = {
  String: { ts: 'string', py: 'str', argument: '"object"' },
  Bool: { ts: 'boolean', py: 'bool', argument: 'true' },
  Undefined: { ts: 'undefined', py: 'None', argument: 'null' },
};

for (const py of [false, true]) {
  const prefix = py ? `from dataclasses import dataclass
from collections.abc import Callable
@dataclass
class Operand:
    runtimeKind: Callable[[],str] | None
` : 'type Operand = {runtimeKind?: ()=>string};';
  const definitions = prefix + '\n' + optional.examples.map(({tagType}) => {
    const tag = tagTypes[tagType];
    return py ? `
def observes${tagType}(op: str, tagName: ${tag.py}, x: Operand):
    """
    @contract
    ensure result == (op == 'typeof' and x.runtimeKind is not None)
    """
    return op == 'typeof' and callable(x.runtimeKind)

def read${tagType}(op: str, tagName: ${tag.py}, x: Operand):
    """
    @contract
    ensure op == 'typeof' or result == 'fallback'
    ensure callable(x.runtimeKind) or result == 'fallback'
    """
    if op == 'typeof' and callable(x.runtimeKind):
        value = x.runtimeKind()
        return 'object' if value == 'null' else value
    return 'fallback'
` : `
/** @contract
 * ensure result === (op === 'typeof' && x.runtimeKind !== undefined)
 */
function observes${tagType}(op:string, tagName:${tag.ts}, x:Operand) {
  return op === 'typeof' && typeof x.runtimeKind === 'function';
}
/** @contract
 * ensure op === 'typeof' || result === 'fallback'
 * ensure typeof x.runtimeKind === 'function' || result === 'fallback'
 */
function read${tagType}(op:string, tagName:${tag.ts}, x:Operand) {
  if (op === 'typeof' && x.runtimeKind) {
    const value = x.runtimeKind();
    return value === 'null' ? 'object' : value;
  }
  return 'fallback';
}
`;
  }).join('\n');
  test((py ? 'Python' : 'TypeScript') + ' verifies optional callable presence and preserves an unknown external invocation', async t => {
    const rows = await analyze(definitions, py ? 'kind.py' : 'kind.ts');
    for (const {id,tagType} of optional.examples) await t.test(id, () => {
      const input = tagTypes[tagType].argument;
      const output = py ? JSON.parse(execFileSync('python3', ['-I','-'], {
        encoding:'utf8',
        input: definitions + `
import json
tag = json.loads('${input}')
read, observes = read${tagType}, observes${tagType}
def fail(): raise AssertionError('inactive callback executed')
print(json.dumps([read('typeof',tag,Operand(lambda:'null')), read('typeof',tag,Operand(lambda:'symbol')),
                  read('other',tag,Operand(fail)), read('typeof',tag,Operand(None)),
                  observes('typeof',tag,Operand(None)), observes('typeof',tag,Operand(fail))]))
`,
      })) : JSON.parse(vm.runInNewContext(ts.transpileModule(definitions + `
const tag = ${tagType === 'Undefined' ? 'undefined' : input};
const read = read${tagType}, observes = observes${tagType};
const fail = () => {throw Error('inactive callback executed')};
JSON.stringify([read('typeof',tag,{runtimeKind:()=>'null'}),read('typeof',tag,{runtimeKind:()=>'symbol'}),
                read('other',tag,{runtimeKind:fail}),read('typeof',tag,{}),
                observes('typeof',tag,{}),observes('typeof',tag,{runtimeKind:fail})]);
`, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText));
      assert.deepEqual(output, ['object','symbol','fallback','fallback',false,true]);
      proved(rows('observes' + tagType));
      const paths = [...rows('read' + tagType), ...rows('read' + tagType,'coverage')];
      assert.ok(paths.some(r => r.policy_result === 'satisfied'));
      assert.ok(paths.some(r => r.policy_result === 'unknown'));
      for (const path of paths) if (path.policy_result !== 'satisfied') {
        assert.equal(path.policy_result, 'unknown');
        assert.ok(path.coverage_gaps.length && path.coverage_gaps.every(gap => /OpaqueCall .*runtimeKind/.test(gap)), JSON.stringify(path.coverage_gaps));
      }
    });
  });
}

test('Python callable instances can override truth and can also be lists', async () => {
  const source = `from typing import Callable

def truthOf(fn: Callable[[],str]):
    """
    @contract
    ensure result == True
    """
    if fn:
        return True
    return False

def listOf(fn: Callable[[],str]):
    """
    @contract
    ensure result == False
    """
    return isinstance(fn,list)
`;
  const observed = JSON.parse(execFileSync('python3', ['-I','-'], {encoding:'utf8',input:source + `
import json
class CallableList(list):
    def __call__(self): return 'list'
class Raises:
    def __call__(self): return 'raises'
    def __bool__(self): raise ValueError('truth')
try:
    truthOf(Raises())
except ValueError as error:
    message = str(error)
print(json.dumps([truthOf(lambda:'fn'), truthOf(CallableList()), listOf(CallableList()), message]))
`}));
  assert.deepEqual(observed, [true,false,true,'truth']);
  const rows = await analyze(source, 'callable_class.py');
  assert.ok(rows('truthOf').some(row => row.policy_result === 'satisfied'));
  const custom = rows('truthOf').filter(row => row.policy_result !== 'satisfied');
  assert.ok(custom.length && custom.every(row => row.policy_result === 'unknown' && row.counterexample === null &&
      row.coverage_gaps.every(gap => gap === 'Python callable instance truth may invoke __bool__ or __len__')));
  assert.ok(rows('listOf').every(row => row.policy_result === 'unknown' &&
      row.coverage_gaps.every(gap => gap === 'Callable annotation does not determine the Python runtime class')));
});
