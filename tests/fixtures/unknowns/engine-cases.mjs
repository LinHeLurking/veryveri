// Minimal value, receiver and call shapes used by the archived engine paths.
export const tsPrelude = `
type EngineKind = { kind: string, syntaxKind?: number };
type EngineTerm = { term?: string, sort?: string, gap?: string, constant?: string };
type EngineSource = { deps: string[] };
type EngineObserved = { term?: string, items?: EngineObserved[] };
type EngineMaybeKind = { type?: EngineKind };
type EngineClassifier = { runtimeKind?: () => string };
type EngineScalarKind = { kind: 'Int'|'Bool'|'Float64'|'String'|'Unknown'|'Opaque'|'Never'|'Null'|'Undefined' };
type EngineSyntaxKind = { kind: 'TypeScriptNode', kinds: number[] };
type EngineAstKind = { kind: 'PythonAST'|'NonNumber'|'Hole' };
type EngineTagKind = { kind: 'RuntimeTag', tag: 'object'|'symbol'|'function' };
type EngineLiteralKind = { kind: 'Literal', values: (string|number|boolean)[] };
type EngineRecordKind = { kind: 'Record', fields: Record<string,string>, mutable: boolean };
type EngineContainerKind = { kind: 'Option'|'Union'|'Seq'|'Set'|'Map', items: string[], pythonList?: boolean };
type EngineShape = EngineScalarKind|EngineSyntaxKind|EngineAstKind|EngineTagKind|EngineLiteralKind|EngineRecordKind|EngineContainerKind;

/** @contract
 * ensure result === desc.kind
 */
function engineAllocate(desc: EngineShape): string { return desc.kind; }

/** @contract
 * ensure conditions.length !== 0 || result.length === facts.length
 */
function engineWithFacts(conditions: string[], facts: {term:string}[]): string[] {
  return [...conditions, ...facts.map(f => f.term)];
}

/** @contract
 * ensure sources.length !== 0 || result.length === 0
 */
function engineDependencies(sources: EngineSource[]): string[] {
  return [...new Set(sources.flatMap(x => x.deps))];
}
/** @contract
 * ensure result.gap === message
 * ensure sources.length !== 0 || result.deps.length === 0
 */
function engineGap(message: string, sources: EngineSource[] = []) {
  return {gap: message, deps: engineDependencies(sources)};
}
/** @contract
 * ensure result === (flag ? 'true' : 'false')
 */
function engineBoolLiteral(flag: boolean): string { return String(flag); }

class EngineServices {
  constructor(public readonly svc: {asserts:boolean, terms:{initial:Map<string,string>}}) {}
  handlesAssert(): boolean { return this.svc.asserts; }
  initialCount(): number { return new Map(this.svc.terms.initial).size; }
  previous(key:string): string | undefined { return this.svc.terms.initial.get(key); }
}
class EngineAnalyzer {
  constructor(public readonly shape:{descriptions:string[]}, public readonly fn:{intent:string}) {}
  bounded(): boolean { return this.shape.descriptions.length > 0 || this.fn.intent === 'bounded_proved'; }
  intent(): string { const {fn} = this; return fn.intent; }
  judge(level = this.intent()): string { return level; }
}
class EngineSolver {
  constructor(public readonly ctx:{config:{timeoutMs:number}}) {}
  timeout(): number { return this.ctx.config.timeoutMs; }
}
async function engineUpdate(state: {n:number}) { state.n += 1; }
function engineObserve(value: EngineObserved | undefined, path: string, observed: Record<string,string>) {
  if (value?.term) observed[path] = value.term;
  value?.items?.forEach((item,index) => engineObserve(item, path + '[' + index + ']', observed));
}
`;

export const pyPrelude = `
import os
import struct
from dataclasses import dataclass
from typing import Callable, Literal, Optional, Union

@dataclass
class EngineFields:
    fields: Optional[dict[str,str]] = None

@dataclass
class EngineExpression:
    op: str
    value: Optional[Union[str,bool]] = None

@dataclass
class EngineCollection:
    items: Optional[list[str]] = None
    entries: Optional[list[str]] = None
    alternatives: Optional[list[bool]] = None

@dataclass
class EngineKind:
    kind: str
    syntaxKind: Optional[int] = None

@dataclass
class EngineMaybeKind:
    type: Optional[EngineKind] = None

@dataclass
class EngineTerm:
    term: Optional[str] = None
    sort: Optional[str] = None
    gap: Optional[str] = None
    constant: Optional[str] = None

@dataclass
class EngineSource:
    deps: list[str]

@dataclass
class EngineFact:
    term: str

@dataclass
class EngineClassifier:
    runtimeKind: Optional[Callable[[], str]] = None

@dataclass
class EngineScalarKind:
    kind: Literal['Int','Bool','Float64','String','Unknown','Opaque','Never','Null','Undefined']

@dataclass
class EngineSyntaxKind:
    kind: Literal['TypeScriptNode']
    kinds: list[int]

@dataclass
class EngineAstKind:
    kind: Literal['PythonAST','NonNumber','Hole']

@dataclass
class EngineTagKind:
    kind: Literal['RuntimeTag']
    tag: Literal['object','symbol','function']

@dataclass
class EngineLiteralKind:
    kind: Literal['Literal']
    values: list[Union[str,int,bool]]

@dataclass
class EngineRecordKind:
    kind: Literal['Record']
    fields: dict[str,str]
    mutable: bool

@dataclass
class EngineContainerKind:
    kind: Literal['Option','Union','Seq','Set','Map']
    items: list[str]
    pythonList: Optional[bool] = None

def engineAllocate(desc: Union[EngineScalarKind,EngineSyntaxKind,EngineAstKind,EngineTagKind,EngineLiteralKind,EngineRecordKind,EngineContainerKind]) -> str:
    """
    @contract
    ensure result == desc.kind
    """
    return desc.kind

def engineWithFacts(conditions: list[str], facts: list[EngineFact]) -> list[str]:
    """
    @contract
    ensure len(conditions) != 0 or len(result) == len(facts)
    """
    return [*conditions, *[f.term for f in facts]]

def engineDependencies(sources: list[EngineSource]) -> list[str]:
    """
    @contract
    ensure len(sources) != 0 or len(result) == 0
    """
    return list(dict.fromkeys(d for s in sources for d in s.deps))

def engineGap(message: str, sources: list[EngineSource]):
    """
    @contract
    ensure result['gap'] == message
    ensure len(sources) != 0 or len(result['deps']) == 0
    """
    return {'gap':message, 'deps':engineDependencies(sources)}

def engineBoolLiteral(flag: bool) -> str:
    """
    @contract
    ensure result == ('true' if flag else 'false')
    """
    return 'true' if flag else 'false'

@dataclass
class EngineTerms:
    initial: dict[str,str]

@dataclass
class EngineOptions:
    asserts: bool
    terms: EngineTerms

@dataclass
class EngineServices:
    svc: EngineOptions
    def handlesAssert(self) -> bool: return self.svc.asserts
    def initialCount(self) -> int: return len(dict(self.svc.terms.initial))
    def previous(self,key:str) -> Optional[str]: return self.svc.terms.initial.get(key)

@dataclass
class EngineDomain:
    descriptions: list[str]

@dataclass
class EngineFn:
    intent: str

@dataclass
class EngineAnalyzer:
    shape: EngineDomain
    fn: EngineFn
    def bounded(self) -> bool: return bool(self.shape.descriptions) or self.fn.intent == 'bounded_proved'
    def intent(self) -> str: return self.fn.intent
    def judge(self, level: Optional[str]=None) -> str: return self.intent() if level is None else level

@dataclass
class EngineConfig:
    timeoutMs: int
@dataclass
class EngineContext:
    config: EngineConfig
@dataclass
class EngineSolver:
    ctx: EngineContext
    def timeout(self) -> int: return self.ctx.config.timeoutMs

@dataclass
class EngineState:
    n: int

async def engineUpdate(state: EngineState):
    state.n += 1

@dataclass
class EngineObserved:
    term: Optional[str] = None
    items: Optional[list['EngineObserved']] = None

def engineObserve(value: Optional[EngineObserved], path:str, observed:dict[str,str]):
    if value is not None and value.term:
        observed[path] = value.term
    if value is not None and value.items is not None:
        for index, item in enumerate(value.items):
            engineObserve(item, path + '[' + str(index) + ']', observed)
`;

// An entry requires its specific diagnostic. Cases without an entry require a proof.
const gaps = new Map();
function expectGap(ids, tsGap, pyGap = tsGap) {
  for (const id of ids.split(' ')) gaps.set(id, { tsGap, pyGap });
}
expectGap('5a42e24 1fef336',
  /^Unknown variable process$/,
  /^OpaqueCall os\.environ\.get: no verified summary$/);
expectGap('cf83778', /^Unsupported binary operator instanceof$/, /^Unsupported type Opaque at err$/);
expectGap('5bd74dc',
  /^Unsupported TypeScript expression NewExpression$/,
  /^dynamic call target or unsupported argument binding$/);
expectGap('8c74aea d16bcf2', /^Incomplete call summary for regressions\.ts::engineWithFacts$/,
  /^Incomplete call summary for regressions\.py::engineWithFacts$/);
expectGap('758711e', /^Unsupported type Option at value\.type$/);
expectGap('3c1cd01', /^Unsupported type Option at value\.fields$/);
expectGap('95ea142', /^Array access may invoke a getter, a proxy trap or an inherited or custom property$/,
  /^Sequence access may invoke a custom Python indexing method$/);
expectGap('992043a', /^Async return may assimilate an unmodeled thenable$/, null);
expectGap('1c1fc2f', /^Shared objects may change while awaiting settlement$/);
expectGap('c401ade', /^OpaqueCall flow\.handlesAssert: no verified summary$/);
expectGap('cf7739a', /^OpaqueCall flow\.initialCount: no verified summary$/);
expectGap('1a748f6', /^OpaqueCall flow\.previous: no verified summary$/);
expectGap('e3c3e51', /^OpaqueCall a\.bounded: no verified summary$/);
expectGap('fda4b52', /^OpaqueCall a\.intent: no verified summary$/);
expectGap('b937701', /^OpaqueCall a\.judge: no verified summary$/);
expectGap('c4b479e', /^OpaqueCall solver\.timeout: no verified summary$/);
expectGap('9ce6ea4 cc6a0a0 a696109 2a7360d',
  /^Incomplete call summary for regressions\.ts::engineDependencies$/,
  /^Incomplete call summary for regressions\.py::engineDependencies$/);
expectGap('d61067a',
  /^Unmodeled assignment target$/,
  /^Dictionary assignment needs a local dictionary and known string key$/);
expectGap('ad3ba2a',
  [/^Unsupported type Option at value\.items$/, /^Incomplete call summary for regressions\.ts::engineObserve$/],
  [/^Unsupported type Option at value\.items$/, /^Incomplete call summary for regressions\.py::engineObserve$/]);
expectGap('a199050',
  /^Incomplete call summary for regressions\.ts::engineObserve$/,
  /^Unmodeled collection effects at regressions\.py::engineObserve on observed$/);
expectGap('e98d684', /^Unsupported type Option at node\.type$/);
expectGap('abfe81b', /^Unsupported operands for ==$/, /^unsupported comparison Is$/);
const customCallableTruth = /^Python callable instance truth may invoke __bool__ or __len__$/;
const selectedKindCall = /^OpaqueCall observed\.runtimeKind: no verified summary$/;
const externalKindCall = /^OpaqueCall x\.runtimeKind: no verified summary$/;
expectGap('a51a33b', selectedKindCall, [selectedKindCall, customCallableTruth]);
expectGap('79c8aaa 891feac 62efa4b', externalKindCall, [externalKindCall, customCallableTruth]);
const unknownIndex = /^Index needs a known sequence shape and index or record key$/;
expectGap('4346a28', [unknownIndex, /^some callback on a nonempty sequence needs element values or a total summary$/]);
expectGap('ec9c208', [/^some requires a modeled sequence$/, unknownIndex]);
expectGap('6798b88', [/^Unknown field length$/, unknownIndex], /^Unsupported sequence or index type$/);
expectGap('dd78f07',
  /^Sequence mutation needs an ordinary locally constructed array$/,
  /^OpaqueCall base\.entries\.append: no verified summary$/);

export function engineCases(registry) {
  const add = (id, ts, py, input, expected, options) =>
    registry.add(id, ts, py, input, expected, {...gaps.get(id), ...options});
  const expression = (id, ts, py, expected) =>
    registry.expression(id, ts, py, expected, gaps.get(id));
  const open = { guard: ['', ''] };

  // Both environment reads preserve their independent default and override paths.
  expression('5a42e24', "typeof (process.env.VERYVERI_TLC_JAR ?? 'tla2tools.jar') === 'string'",
    "isinstance(os.environ.get('VERYVERI_TLC_JAR', 'tla2tools.jar'), str)", true);
  expression('1fef336', "[...new Set([process.env.VERYVERI_Z3, 'z3'])].includes('z3')",
    "'z3' in set([os.environ.get('VERYVERI_Z3'), 'z3'])", true);
  add('cf83778', ['err: unknown', 'return err instanceof Error ? err.message : String(err);'],
    ['err: object', 'return str(err.args[0]) if isinstance(err, Exception) and len(err.args) == 1 else str(err)'],
    ['timed out'], 'timed out', { ...open, tsArguments: "new Error('timed out')", pyArguments: "ValueError('timed out')",
      ensure: ["!(err instanceof Error) || result === err.message", 'not isinstance(err, Exception) or len(err.args) != 1 or result == str(err.args[0])'] });
  expression('5bd74dc',
    "(()=>{const bytes=new DataView(new ArrayBuffer(8));bytes.setFloat64(0,-0);return bytes.getBigUint64(0).toString(16);})()",
    "struct.pack('>d', -0.0).hex()", '8000000000000000');

  const factInput = [['pre'], [{term:'a'},{term:'b'}]];
  const factOpts = {...open, pyArguments:"['pre'], [EngineFact('a'),EngineFact('b')]"};
  add('8c74aea', ['conditions: string[], facts: {term:string}[]',
    'const n=facts.length; engineWithFacts(conditions,facts); return facts.length===n;'],
    ['conditions: list[str], facts: list[EngineFact]',
      'n=len(facts)\nengineWithFacts(conditions,facts)\nreturn len(facts)==n'], factInput, true, factOpts);
  add('d16bcf2', ['conditions: string[], facts: {term:string}[]', 'return engineWithFacts(conditions,facts).length;'],
    ['conditions: list[str], facts: list[EngineFact]', 'return len(engineWithFacts(conditions,facts))'],
    [[], factInput[1]], 2, {guard:['conditions.length === 0','len(conditions) == 0'],
      pyArguments:"[], [EngineFact('a'),EngineFact('b')]",ensure:['result === facts.length','result == len(facts)']});

  add('758711e', ["value: EngineMaybeKind, kind: 'Null'|'Undefined'", 'return value.type?.kind === kind;'],
    ['value: EngineMaybeKind, kind: str', 'return value.type is not None and value.type.kind == kind'],
    [{type:{kind:'Null'}},'Null'], true, {pyArguments:"EngineMaybeKind(EngineKind('Null')), 'Null'",
      guard:["value.type?.kind === kind", 'value.type is not None and value.type.kind == kind']});
  for (const [id, desc, python, sample] of [
    ['25da23f','EngineScalarKind','EngineScalarKind','Bool'], ['c0a859a','EngineAstKind','EngineAstKind','Hole'],
  ]) {
    add(id, [`desc: ${desc} | EngineContainerKind`, "return desc.kind==='Seq' && !!desc.pythonList;"],
      [`desc: Union[${python},EngineContainerKind]`, "return desc.kind=='Seq' and bool(desc.pythonList)"],
      [{kind: sample}], false, { guard:[`desc.kind === '${sample}'`, `desc.kind == '${sample}'`], pyArguments:`${python}('${sample}')` });
  }
  add('3c1cd01',['value: {fields?: Record<string,string>}', 'return !!value.fields;'],
    ['value: EngineFields', 'return value.fields is not None'],
    [{fields:{}}],true, {guard:['value.fields !== undefined', 'value.fields is not None'],pyArguments:'EngineFields({})'});

  // Each callable captures a different input from the production closure.
  add('fa88847',['env: string, old: string', "const evaluate=(expr:string)=>expr==='old'?old:env; return evaluate('old');"],
    ['env: str, old: str', "evaluate=lambda expr: old if expr=='old' else env\nreturn evaluate('old')"],
    ['exit','entry'], 'entry', {...open, ensure:['result === old', 'result == old']});
  add('95ea142',['locals: string[], index: number', 'const arg=(i:number)=>locals[i]; return arg(index);'],
    ['locals: list[str], index: int', 'arg=lambda i:locals[i]\nreturn arg(index)'], [['a','b'],1], 'b',
    { guard:['index === 1 && locals.length > 1','index == 1 and len(locals) > 1'],
      ensure:['result === locals[index]','result == locals[index]']});
  add('957240c',['entry: string, allowOld: boolean', "const sub=(old:boolean)=>old && allowOld ? entry : 'current';return sub(true);"],
    ['entry: str, allowOld: bool',"sub=lambda old:entry if old and allowOld else 'current'\nreturn sub(True)"],
    ['initial',true], 'initial', {guard:['allowOld','allowOld'], ensure:['result === entry','result == entry']});
  add('9448d0d',['e: {op:string, value?:string|boolean}', "return e.op !== 'lambda' && e.op === 'index' && e.value === 'python';"],
    ['e: EngineExpression', "return e.op != 'lambda' and e.op=='index' and e.value=='python'"],
    [{op:'index',value:'python'}], true, {guard:["e.op === 'index' && e.value === 'python'", "e.op=='index' and e.value=='python'"],pyArguments:"EngineExpression('index','python')"});
  add('992043a',["kind: 'break'|'continue'",'return [{status:kind}];'],
    ['kind: str', "return [{'status':kind}]"], ['continue'], [{status:'continue'}],
    { ...open,async:true,ensure:['result.length === 1 && result[0].status === kind','len(result)==1 and result[0]["status"]==kind'] });
  add('1c1fc2f',['state: {n:number}', 'const before=state.n; await engineUpdate(state); return state.n-before;'],
    ['state: EngineState', 'before=state.n\nawait engineUpdate(state)\nreturn state.n-before'],
    [{n:1}],1, {async:true,guard:['state.n===1','state.n==1'],pyArguments:'EngineState(1)'});

  // These instance fields come from constructor-injected services in the real engine.
  const receiver = {
    tsArguments:"new EngineServices({asserts:true,terms:{initial:new Map([['x','old']])}})",
    pyArguments:"EngineServices(EngineOptions(True,EngineTerms({'x':'old'})))", guard:['','']
  };
  add('c401ade',['flow: EngineServices','return flow.handlesAssert();'],
    ['flow: EngineServices','return flow.handlesAssert()'],[null],true,
    {...receiver,ensure:['result === flow.svc.asserts','result == flow.svc.asserts']});
  add('cf7739a',['flow: EngineServices','return flow.initialCount();'],
    ['flow: EngineServices','return flow.initialCount()'],[null],1,
    {...receiver,ensure:['result === flow.svc.terms.initial.size','result == len(flow.svc.terms.initial)']});
  add('1a748f6',['flow: EngineServices','return flow.previous("x");'],
    ['flow: EngineServices','return flow.previous("x")'],[null],'old',
    {...receiver,ensure:["result === flow.svc.terms.initial.get('x')","result == flow.svc.terms.initial.get('x')"]});
  const analyzer = {
    tsArguments:"new EngineAnalyzer({descriptions:[]},{intent:'bounded_proved'})",
    pyArguments:"EngineAnalyzer(EngineDomain([]),EngineFn('bounded_proved'))", guard:['','']
  };
  add('e3c3e51',['a: EngineAnalyzer','return a.bounded();'],['a: EngineAnalyzer','return a.bounded()'],
    [null],true,{...analyzer,ensure:["result === (a.shape.descriptions.length>0 || a.fn.intent==='bounded_proved')", "result == (len(a.shape.descriptions)>0 or a.fn.intent=='bounded_proved')"]});
  add('fda4b52',['a: EngineAnalyzer','return a.intent();'],['a: EngineAnalyzer','return a.intent()'],
    [null],'bounded_proved',{...analyzer,ensure:['result === a.fn.intent','result == a.fn.intent']});
  add('b937701',['a: EngineAnalyzer','return a.judge();'],['a: EngineAnalyzer','return a.judge()'],
    [null],'bounded_proved',{...analyzer,ensure:['result === a.fn.intent','result == a.fn.intent']});
  add('c4b479e',['solver: EngineSolver','return solver.timeout();'],['solver: EngineSolver','return solver.timeout()'],
    [null],17,{...open,tsArguments:'new EngineSolver({config:{timeoutMs:17}})',pyArguments:'EngineSolver(EngineContext(EngineConfig(17)))',
    ensure:['result === solver.ctx.config.timeoutMs','result == solver.ctx.config.timeoutMs']});

  const sourceParams = ['sources: EngineSource[]','sources: list[EngineSource]'];
  const sources = [[{deps:['parent','root']},{deps:['root']}]];
  const opts = { ...open, pyArguments:"[EngineSource(['parent','root']), EngineSource(['root'])]" };
  for(const [before, summary, arg, field] of [
    ['9ce6ea4','cc6a0a0','exhausted','gap'], ['a696109','2a7360d','term','term'],
  ]) {
    add(before,[sourceParams[0],'const n=sources.length; engineDependencies(sources); return n===sources.length;'],
      [sourceParams[1],'n=len(sources)\nengineDependencies(sources)\nreturn n==len(sources)'],sources,true,opts);
    add(summary,[sourceParams[0],`const result = {${field}:'${arg}',deps:engineDependencies(sources)};
return result.${field};`],
      [sourceParams[1],`result = {'${field}':'${arg}', 'deps':engineDependencies(sources)}
return result['${field}']`],sources,arg,opts);
  }

  // These pairs exercise distinct observations along the same nested call chain:
  // caller-visible effects, the gap object, and the dependencies inside that object.
  const gapChains = [
    {
      ids:['8bd5d75','21c24c796389ed875da54f53-67f12a262d','21c24c796389ed875da54f53-1d0f57a5b3'],
      tsParam:'n: number', pyParam:'n: float', input:[0.5],
      tsGuard:'!Number.isSafeInteger(n)', pyGuard:'n > 0.0 and n < 1.0',
      message:'Inexact numeric literal', pyArgs:'0.5',
    },
    {
      ids:['8718d19','7ad8b93359903a8e083065f3-d5794f98f0','7ad8b93359903a8e083065f3-95399622ef'],
      tsParam:'desc: EngineSyntaxKind', pyParam:'desc: EngineSyntaxKind', input:[{kind:'TypeScriptNode',kinds:[]}],
      tsGuard:"desc.kind==='TypeScriptNode'", pyGuard:"desc.kind=='TypeScriptNode'",
      message:'Unsupported type TypeScriptNode', pyArgs:"EngineSyntaxKind('TypeScriptNode',[])",
    },
    {
      ids:['31edb72','bbb25b9b337d4f0e7640a2ad-59b51ca43c','bbb25b9b337d4f0e7640a2ad-d08d835a3e'],
      tsParam:'key: EngineTerm', pyParam:'key: EngineTerm', input:[{}],
      tsGuard:'!key.sort && !key.gap', pyGuard:'key.sort is None and key.gap is None',
      message:'Collection key needs scalar identity', pyArgs:'EngineTerm()',
    },
  ];
  for(const g of gapChains) {
    const tsCall = `engineGap('${g.message}')`, pyCall = `engineGap('${g.message}', [])`;
    const options={guard:[g.tsGuard,g.pyGuard],pyArguments:g.pyArgs};
    const fallback = (value) => typeof value === 'boolean' ? ['false','False'] : typeof value==='number' ? ['-1','-1'] : ["''","''"];
    const observe = (index, tsExpr, pyExpr, value) => {
      const [tsElse, pyElse]=fallback(value);
      add(g.ids[index],[g.tsParam,`if (${g.tsGuard}) {return ${tsExpr};} return ${tsElse};`],
        [g.pyParam,`if ${g.pyGuard}:\n    return ${pyExpr}\nreturn ${pyElse}`],g.input,value,options);
    };
    add(g.ids[0],[g.tsParam,`if (!(${g.tsGuard})) return false;
const sources:EngineSource[]=[]; const before=sources.length;
engineGap('${g.message}',sources); return sources.length===before;`],
      [g.pyParam,`if not (${g.pyGuard}): return False
sources=[]
before=len(sources)
engineGap('${g.message}',sources)
return len(sources)==before`],g.input,true,options);
    observe(1,`${tsCall}.gap`,`${pyCall}['gap']`,g.message);
    observe(2,`${tsCall}.deps.length`,`len(${pyCall}['deps'])`,0);
  }

  for(const [id,t,data,args] of [
    ['2b78d66','EngineScalarKind',{kind:'Int'},"'Int'"],
    ['79b4efb','EngineSyntaxKind',{kind:'TypeScriptNode',kinds:[263]},"'TypeScriptNode',[263]"],
    ['1343f76','EngineAstKind',{kind:'Hole'},"'Hole'"],
    ['0eaf173','EngineTagKind',{kind:'RuntimeTag',tag:'symbol'},"'RuntimeTag','symbol'"],
    ['12986b7','EngineLiteralKind',{kind:'Literal',values:['ok',1]},"'Literal',['ok',1]"],
    ['1bc7344','EngineRecordKind',{kind:'Record',fields:{field:'String'},mutable:false},"'Record',{'field':'String'},False"],
    ['b426d6b','EngineContainerKind',{kind:'Seq',items:['String']},"'Seq',['String']"],
  ]) {
    add(id,[`desc: ${t}`,'return engineAllocate(desc);'],[`desc: ${t}`,'return engineAllocate(desc)'],
      [data],data.kind,{...open,pyArguments:`${t}(${args})`,ensure:['result === desc.kind','result == desc.kind']});
  }
  for(const [id, type, kind] of [['ad02709','EngineScalarKind','Int'],['6013ac6','EngineAstKind','NonNumber']]) {
    add(id,[`desc: ${type} | EngineContainerKind`, "return desc.kind==='Option' && desc.items.every(x=>x==='String');"],
      [`desc: Union[${type},EngineContainerKind]`, "return desc.kind=='Option' and all(x=='String' for x in desc.items)"],
      [{kind}],false,{guard:[`desc.kind==='${kind}'`,`desc.kind=='${kind}'`],pyArguments:`${type}('${kind}')`});
  }

  add('d61067a',['path: string, term: string','const observed:Record<string,string>={}; observed[path]=term; return observed[path];'],
    ['path: str, term: str','observed={}\nobserved[path]=term\nreturn observed[path]'],['node.term','x'],'x',
    {guard:["path!=='__proto__'",''],ensure:['result === term','result == term']});
  for(const [id, present] of [['ad3ba2a',true],['a199050',false]]) {
    const observed = present ? {items:[{term:'v'}]} : null;
    add(id,['value: EngineObserved | undefined',
      "const out:Record<string,string>={};engineObserve(value,'root',out);return Object.keys(out).length;"],
    ['value: Optional[EngineObserved]',"out={}\nengineObserve(value,'root',out)\nreturn len(out)"],[observed],present?1:0,
      {guard:present?['value !== undefined && !value.term && value.items !== undefined && value.items.length === 1 && !!value.items[0].term && value.items[0].items === undefined',
        'value is not None and not value.term and value.items is not None and len(value.items)==1 and bool(value.items[0].term) and value.items[0].items is None']:['value === undefined','value is None'],

        tsArguments:present?undefined:'undefined',pyArguments:present?"EngineObserved(items=[EngineObserved(term='v')])":'None'});
  }

  add('e98d684',['node: EngineMaybeKind', "return node.type?.kind==='Record' ? node.type.syntaxKind : undefined;"],
    ['node: EngineMaybeKind',"return node.type.syntaxKind if node.type is not None and node.type.kind=='Record' else None"],
    [{type:{kind:'Record',syntaxKind:263}}],263,{guard:["node.type?.kind==='Record' && node.type.syntaxKind===263",
      "node.type is not None and node.type.kind=='Record' and node.type.syntaxKind==263"],pyArguments:"EngineMaybeKind(EngineKind('Record',263))"});
  add('abfe81b',['key: string','const fields={key}; const a={fields}; const b={fields}; return !!a.fields && a.fields===b.fields;'],
    ['key: str',"fields={'key':key}\na={'fields':fields}\nb={'fields':fields}\nreturn a['fields'] is not None and a['fields'] is b['fields']"],
    ['a'],true,open);
  for (const [id,left,right] of [
    ['53f819b','left','right'],['1cbbeb7',undefined,'right'],['cbfc909','a-key','b-key'],['eca4450',undefined,'b-key'],
  ]) {
    const other=left ?? right, leftFirst=left!==undefined;
    add(id,['a: EngineTerm, b: EngineTerm',"if (a.gap || b.gap) return a.gap ?? b.gap; return 'ok';"],
      ['a: EngineTerm, b: EngineTerm',"if a.gap or b.gap:\n    return a.gap if a.gap is not None else b.gap\nreturn 'ok'"],
      [leftFirst?{gap:left}:{},{gap:right}],other,{pyArguments:`EngineTerm(gap=${leftFirst?JSON.stringify(left):'None'}),EngineTerm(gap='${right}')`,
        guard:leftFirst?['!!a.gap','bool(a.gap)']:['a.gap === undefined && !!b.gap','a.gap is None and bool(b.gap)'],
        ensure:[`result === ${leftFirst?'a':'b'}.gap`,`result == ${leftFirst?'a':'b'}.gap`]});
  }
  for (const [id, equalSort] of [['c99fce4',false],['8d6ef7f',true]]) {
    const guard = equalSort ? ['a.sort === b.sort && a.term === b.term','a.sort == b.sort and a.term == b.term']
      : ['a.sort !== b.sort','a.sort != b.sort'];
    add(id,['a: EngineTerm, b: EngineTerm',"if (a.sort!==b.sort) return engineBoolLiteral(false); return engineBoolLiteral(a.term===b.term);"],
      ['a: EngineTerm, b: EngineTerm',"if a.sort!=b.sort: return engineBoolLiteral(False)\nreturn engineBoolLiteral(a.term==b.term)"],
      [{sort:'String',term:'s'},{sort:equalSort?'String':'Int',term:'s'}],equalSort?'true':'false',
      {guard,pyArguments:`EngineTerm(sort='String',term='s'), EngineTerm(sort='${equalSort?'String':'Int'}',term='s')`});
  }
  add('5fc8fce',['a: EngineTerm, b: EngineTerm',"return a.constant !== undefined && b.constant !== undefined && a.constant === b.constant;"],
    ['a: EngineTerm, b: EngineTerm',"return a.constant is not None and b.constant is not None and a.constant == b.constant"],
    [{constant:'x'},{constant:'x'}],true,{guard:['a.constant !== undefined && a.constant === b.constant',
      'a.constant is not None and a.constant == b.constant'],pyArguments:"EngineTerm(constant='x'),EngineTerm(constant='x')"});
  add('a51a33b',['a: EngineClassifier, b: EngineClassifier',"const observed = a.runtimeKind ? a : b; return !!observed.runtimeKind && observed.runtimeKind() === 'null';"],
    ['a: EngineClassifier, b: EngineClassifier',"observed=a if a.runtimeKind else b\nreturn observed.runtimeKind is not None and observed.runtimeKind()=='null'"],
    [null,null],true,{...open,tsArguments:"{}, {runtimeKind:()=> 'null'}",pyArguments:"EngineClassifier(), EngineClassifier(lambda:'null')",
      ensure:['typeof a.runtimeKind === "function" || typeof b.runtimeKind === "function" || result === false',
        "callable(a.runtimeKind) or callable(b.runtimeKind) or result == False"]});
  for(const [id,tag,pyTag] of [['79c8aaa','str',"'str'"],['891feac',true,'True'],['62efa4b',undefined,'None']]) {
    add(id,['x: EngineClassifier, tag: string|boolean|undefined',
      "if (x.runtimeKind) { const kind=x.runtimeKind(); return kind === 'null' ? 'object' : kind; } return String(tag);"],
    ['x: EngineClassifier, tag: Union[str,bool,None]',
      "if x.runtimeKind:\n    kind=x.runtimeKind()\n    return 'object' if kind=='null' else kind\nreturn str(tag)"],
      [null,tag??null],'object',{guard:['!!x.runtimeKind','callable(x.runtimeKind)'],
        ensure:["result !== 'null'", "not x.runtimeKind or result != 'null'"],
        tsArguments:`{runtimeKind:()=> 'null'}, ${JSON.stringify(tag) ?? 'undefined'}`,
        pyArguments:`EngineClassifier(lambda:'null'), ${pyTag}`});
  }
  add('4346a28',['options: string[] | undefined, other: string', 'return options ? options.some(x=>x===other) : false;'],
    ['options: Optional[list[str]], other: str','return any(x==other for x in options) if options is not None else False'],
    [['Int','String'],'Int'],true,{guard:['options !== undefined && options.length===2 && options[0]===other',
      'options is not None and len(options)==2 and options[0]==other']});
  add('ec9c208',['v: {alternatives?: boolean[]}', 'return v.alternatives ? v.alternatives.some(x=>x) : false;'],
    ['v: EngineCollection','return any(v.alternatives) if v.alternatives is not None else False'],
    [{alternatives:[false,true]}],true,{guard:['v.alternatives !== undefined && v.alternatives.length===2 && v.alternatives[1]',
      "v.alternatives is not None and len(v.alternatives)==2 and v.alternatives[1]"],pyArguments:'EngineCollection(alternatives=[False,True])' });
  add('6798b88',['base: {items?:string[]}, i:number',"return base.items && i>=0 && i<base.items.length ? base.items[i] : 'outside';"],
    ['base: EngineCollection, i:int',"return base.items[i] if base.items is not None and 0<=i<len(base.items) else 'outside'"],
    [{items:['first','second']},1],'second',{guard:['base.items !== undefined && i>=0 && i<base.items.length',
      "base.items is not None and 0<=i<len(base.items)"],ensure:['result===base.items[i]',"result==base.items[i]"],pyArguments:"EngineCollection(items=['first','second']),1"});
  add('dd78f07',['base: {entries?:string[]}, key:string', "if (!base.entries) return false; base.entries.push(key);return true;"],
    ['base: EngineCollection, key:str', "if base.entries is None: return False\nbase.entries.append(key)\nreturn True"],
    [{entries:[]},'k'],true,{guard:['base.entries !== undefined',"base.entries is not None"],pyArguments:"EngineCollection(entries=[]),'k'"});
}
