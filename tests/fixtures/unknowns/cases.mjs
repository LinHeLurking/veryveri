import * as frontend from './frontend-cases.mjs';
import * as engine from './engine-cases.mjs';

// Each pair reduces the operation at the archived source location to a small executable example.
// IDs refer to baseline.jsonl. Rows sharing an operation can have different inputs and expected results.
export const cases = [];
function add(ids, ts, py, input, expected, options = {}) {
  for (const id of ids.split(' ')) cases.push({ id, ts, py, input, expected, ...options });
}

const integerTerm = ['n: number', 'return n < 0 ? `(- ${-n})` : String(n);'];
const pyIntegerTerm = ['n: int', "return f'(- {-n})' if n < 0 else str(n)"];
add('1fa3080', integerTerm, pyIntegerTerm, [-3], '(- 3)');
add('9751772', integerTerm, pyIntegerTerm, [0], '0');
add('9730bdd', integerTerm, pyIntegerTerm, [-17], '(- 17)');
add('a6b9f61', integerTerm, pyIntegerTerm, [42], '42');
add('1836a0d', ['n: number', 'return Number.isSafeInteger(n) ? String(n) : "inexact";'],
  ['n: int', 'return str(n) if -9007199254740991 <= n <= 9007199254740991 else "inexact"'], [-42], '-42');
add('5cc3893', ['flag: boolean', 'return String(flag);'], ['flag: bool', 'return str(flag)'], [false], 'false', { pyExpected: 'False' });
add('1d7edc1', ['name: string', 'return String(name);'], ['name: str', 'return str(name)'], ['fn'], 'fn');
add('f9856e6', ['node: {op: string, value: string}', "return node.op === 'var' ? String(node.value) : '';"],
  ['node: Node', "return str(node.value) if node.op == 'var' else ''"], [{op:'var',value:'x'}], 'x',
  { pyArguments: "Node('var', 'x')", guard: ["node.op === 'var' && node.value === 'x'", "node.op == 'var' and node.value == 'x'"] });
const interpolate = ['x: string, y: string', 'return `(= ${x} ${y})`;'];
const pyInterpolate = ['x: str, y: str', 'return f"(= {x} {y})"'];
add('30e8a04', interpolate, pyInterpolate, ['a','b'], '(= a b)');
add('6162ff6', ['x: string, y: string', 'return `(fp.eq ${x} ${y})`;'],
  ['x: str, y: str', 'return f"(fp.eq {x} {y})"'], ['lhs','rhs'], '(fp.eq lhs rhs)');

export const tsPrelude = frontend.tsPrelude + '\n' + engine.tsPrelude + '\n' + `/** @contract
 * ensure result === n.value
 */
function pathLabel(n:{op:string,value:string}) {return n.value;}
/** @contract
 * ensure result === n.value
 */
function bindOperation(n:{op:string,value:string}) {return n.value;}
/** @contract
 * ensure result === (n.op === 'typeof')
 */
function inspectNode(n:{op:string,value:string}) {return n.op==='typeof';}
function completed(x: {done: boolean}) { return x.done; }
function isConstant(n: number) { return n >= 0; }`;
export const pyPrelude = frontend.pyPrelude + '\n' + engine.pyPrelude + '\n' + `import re
def completed(x): return x['done']
def isConstant(n): return n >= 0
@dataclass(frozen=True)
class Node:
    op: str
    value: str
def pathLabel(n: Node) -> str:
    """
    @contract
    ensure result == n.value
    """
    return n.value
def bindOperation(n: Node) -> str:
    """
    @contract
    ensure result == n.value
    """
    return n.value
def inspectNode(n: Node) -> bool:
    """
    @contract
    ensure result == (n.op == 'typeof')
    """
    return n.op=='typeof'
`;

// Closed examples preserve ordered iteration, repeated values and empty inputs.
function expression(ids, ts, py, expected, options = {}) {
  add(ids, ['', 'return ' + ts + ';'], ['', 'return ' + py], [], expected, options);
}
function body(ids, ts, py, expected, options = {}) {
  add(ids, ['', ts], ['', py], [], expected, options);
}
expression('c941f80', "[...new Set(['leaf','leaf','root'])].join('/')", "'/'.join(dict.fromkeys(['leaf','leaf','root']))", 'leaf/root');
expression('3ab0596', "[...new Set(['right','left','right'])].length", "len(set(['right','left','right']))", 2);
expression('64ff6ac', "[...['requires'], ...[{term:'fact'}].map(f => f.term)].join('/')", "'/'.join([*['requires'], *[f['term'] for f in [{'term':'fact'}]]])", 'requires/fact');
expression('3af2ae3', "[...new Set([{deps:['a']},{deps:['a','b']}].flatMap(v => v.deps))].length", "len(set(d for v in [['a'], ['a','b']] for d in v))", 2);
expression('c4e86f1', "new Map([...new Map([['file','source']])]).get('file')", "dict([*{'file':'source'}.items()]).get('file')", 'source');
expression('1085257', "new Map([...new Map([['keep',1],['drop',2]])].filter(([k])=>k==='keep')).size", "len(dict((k,v) for k,v in {'keep':1,'drop':2}.items() if k=='keep'))", 1);
expression('6787d48', "[...new Map([['p',[{mutable:true}]]]).values()].some(xs=>xs.some(x=>x.mutable))", "any(any(x['mutable'] for x in xs) for xs in {'p':[{'mutable':True}]}.values())", true);
body('4c4acb2', "const [command, ...rest] = ['check','a','b']; return command + rest.join('/');",
  "command, *rest = ['check','a','b']\nreturn command + '/'.join(rest)", 'checka/b');
body('f4f8981', "const [root,...keys]='r.a.b'.split('.'); return root+keys.join('/');",
  "root, *keys = 'r.a.b'.split('.')\nreturn root+'/'.join(keys)", 'ra/b');
body('710a529', "const [root,...rest]='x'.split('.'); return rest.length;",
  "root, *rest = 'x'.split('.')\nreturn len(rest)", 0);
body('65d5771', "const [receiver,...args]=['set','x','y']; return args[1];",
  "receiver, *args = ['set','x','y']\nreturn args[1]", 'y');
body('43f85d0', "const [head,...tail]='mod.fn'.split('.'); return head;",
  "head, dot, tail = 'mod.fn'.partition('.')\nreturn head", 'mod');
expression('3f889e6', "'A😀'.split('').length", "len('A😀'.encode('utf-16-le')) // 2", 3);
expression('d4c8447', "'a😀b'.length", "len('a😀b'.encode('utf-16-le', 'surrogatepass')) // 2", 4);
expression('8b9e5a4', "'row.text'.split('.')[1]", "'row.text'.split('.')[1]", 'text');
expression('62ab585', "' a, b '.split(',').map(x=>x.trim()).join('|')", "'|'.join(x.strip() for x in ' a, b '.split(','))", 'a|b');
expression('dcc2c79', `'"name"'.startsWith('"')`, `'"name"'.startswith('"')`, true);
expression('30d4071', "['unsupported','field'].join('; ')", "'; '.join(['unsupported','field'])", 'unsupported; field');
expression('b03e815', "`(and ${['a','b'].join(' ')})`", "f\"(and {' '.join(['a','b'])})\"", '(and a b)');
expression('83eb1e0', "`(or ${['b','c'].join(' ')})`", "f\"(or {' '.join(['b','c'])})\"", '(or b c)');
expression('b04a230', 'JSON.stringify("a\\nb")', 'json.dumps("a\\nb")', '"a\\nb"');
expression('49da5fd', 'JSON.stringify(-3)', 'json.dumps(-3)', '-3');
expression('bed6a71', "Number.isInteger(1.25)", "(1.25).is_integer()", false);
expression('85c1872', "/^-?\\d+n?$/.test('-9n') ? Number('-9n'.replace(/n$/,'')) : 0", "int('-9n'.removesuffix('n')) if re.fullmatch(r'-?\\d+n?', '-9n') else 0", -9);
expression('b8f920e', "/\\.(?:py|ts)$/.test('x.d.ts') && !'x.d.ts'.endsWith('.d.ts')", "bool(re.search(r'\\.(?:py|ts)$','x.d.ts')) and not 'x.d.ts'.endswith('.d.ts')", false);
expression('16a8f29', "/^[+-]?\\d+$/.test('-100')", "bool(re.fullmatch(r'[+-]?\\d+', '-100'))", true);
expression('4ab5dfa', "/^TLC Version (.*)/.exec('TLC Version 2.19')?.[1]", "re.match(r'^TLC Version (.*)', 'TLC Version 2.19')[1]", '2.19');
expression('ec6f2be', "'x\\\\u{41}'.replace(/\\\\u\\{([0-9a-f]+)\\}/g, (_,code)=>String.fromCodePoint(parseInt(code,16)))", "re.sub(r'\\\\u\\{([0-9a-f]+)\\}',lambda m: chr(int(m[1],16)),'x\\\\u{41}')", 'xA');
expression('e6bd7b3', "'first\\r\\nsecond'.split(/\\r?\\n/).slice(1,2)[0]", "re.split(r'\\r?\\n','first\\r\\nsecond')[1:2][0]", 'second');
expression('d27d7fa', "'/**abc*/'.replace(/^\\/\\*+/,m=>' '.repeat(m.length)).replace(/\\*\\/$/,'  ')", "re.sub(r'\\*/$','  ',re.sub(r'^/\\*+',lambda m:' '*len(m[0]),'/**abc*/'))", '   abc  ');
expression('d5df16e', "'init\\r\\nnext'.split(/\\r?\\n/).length", "len(re.split(r'\\r?\\n','init\\r\\nnext'))", 2);
expression('a0ec3c6', "['header','@contract'].findIndex(s=>/^@contract\\b/.test(s))", "next(i for i,s in enumerate(['header','@contract']) if re.match(r'^@contract\\b',s))", 1);
expression('b9051fd', "('(x)'.match(/\\(|\\)|[^()]+/g) ?? []).join('|')", "'|'.join(re.findall(r'\\(|\\)|[^()]+','(x)'))", '(|x|)');
expression('fbfc778', "('always ready'.match(/[A-Za-z_]+/g) ?? [])[0]", "re.findall(r'[A-Za-z_]+','always ready')[0]", 'always');
expression('2a6bc4b', "/^(verify)\\s*:\\s*(.+)$/.exec('verify: proved')?.[2]", "re.fullmatch(r'(verify)\\s*:\\s*(.+)','verify: proved')[2]", 'proved');
expression('7e212a3', "[['stmt'],['return']].flatMap(nodes=>nodes).length", "len([n for nodes in [['stmt'],['return']] for n in nodes])", 2);
expression('aaf77d3', "[1,2].map(n=>n+1)[1]", "[n+1 for n in [1,2]][1]", 3);
expression('0db2443', "Object.entries({a:'ts',b:'py'}).map(([k,v])=>k+v)[1]", "[k+v for k,v in {'a':'ts','b':'py'}.items()][1]", 'bpy');
expression('9cd9c11', "[{functions:['a','b']},{functions:[]}].flatMap(ir=>ir.functions).length", "len([f for ir in [{'functions':['a','b']},{'functions':[]}] for f in ir['functions']])", 2);
expression('36be1f2', "['unknown','foreign','pure'].find(e=>['foreign','pure'].includes(e))", "next((e for e in ('unknown','foreign','pure') if e in ('foreign','pure')), 'pure')", 'foreign');
expression('d7be12d', "[{term:'ok'},{term:''}].find(x=>!x.term)?.term", "next(x for x in [{'term':'ok'},{'term':''}] if not x['term'])['term']", '');
expression('0634563', "[{init:true},{init:false}].some(d=>d.init)", "any(d['init'] for d in [{'init':True},{'init':False}])", true);
expression('fed669b', "[{constant:true},{constant:false}].every(p=>p.constant)", "all(p['constant'] for p in [{'constant':True},{'constant':False}])", false);
expression('78f46d8', "[...new Set([{facts:['x','y']},{facts:['y']}].flatMap(p=>p.facts))].length", "len(set(x for p in [{'facts':['x','y']},{'facts':['y']}] for x in p['facts']))", 2);
expression('ef273cd', "[{term:'x'},{term:'y'}].map(f=>f.term)[1]", "[f['term'] for f in [{'term':'x'},{'term':'y'}]][1]", 'y');
expression('e11c970', "['','a','b'].map(x=>x).filter(x=>!!x).length", "len([x for x in ['','a','b'] if x])", 2);
expression('ef25cea', "['a','b'].map(t=>t==='b').includes(true)", "True in [t=='b' for t in ['a','b']]", true);
expression('a9bce16', "[1,2].map(n=>String(n))[1]", "[str(n) for n in [1,2]][1]", '2');
expression('7d2a21d', "['String','Opaque'].every(t=>['String','Int'].includes(t))", "all(t in ['String','Int'] for t in ['String','Opaque'])", false);
expression('991a36e', "['pass','raise'].some(s=>s!=='pass') && ['pass','raise'].every((s,i)=>s==='pass'||i===1)", "any(s!='pass' for s in ['pass','raise']) and all(s=='pass' or i==1 for i,s in enumerate(['pass','raise']))", true);
expression('922f30d', "[{deps:[]},{deps:['a']}].some(v=>v.deps.length>0)", "any(len(v['deps'])>0 for v in [{'deps':[]},{'deps':['a']}])", true);
expression('16b6815', "[{done:true},{done:false}].every(completed)", "all(map(completed, [{'done':True},{'done':False}]))", false);
expression('8672a68', "[1,2,3].every(isConstant)", "all(map(isConstant,[1,2,3]))", true);
expression('beef478', "(()=>{let s=''; function visit(x:string){s+=x} ['x','y'].forEach(visit);return s})()", "''.join(map(str,['x','y']))", 'xy');

const filterRows = ['query: string', "return ['one','other'].filter(r=>r===query).length;"];
const filterRowsPy = ['query: str', "return len([r for r in ['one','other'] if r==query])"];
add('cdf5e91', filterRows, filterRowsPy, ['one'], 1);
expression('3bc6f8a', "['one','other'].filter(r=>true).length", "len([r for r in ['one','other'] if True])", 2);
body('cd7379f', "const xs:string[]=[]; let result=''; for(const x of xs.length?xs:['.']) result+=x; return result;",
  "xs=[]\ns=''\nfor x in xs if xs else ['.']:\n    s+=x\nreturn s", '.');
function countRows(id, field, sample) {
  add(id, ['xs: string[]', `let count=0; for (const ${field} of xs) {count=count+1;} return count;`],
    ['xs: list[str]', `count=0\nfor ${field} in xs:\n    count+=1\nreturn count`], [sample], sample.length,
    { guard:['',''], ensure:['result === xs.length','result == len(xs)'] });
}
countRows('2441dba', 'ir', ['fn']);
countRows('cf544eb','row',['root','leaf']);
countRows('4a7785b','stmt',['assign','return']);
countRows('908c948','clause',['require','ensure']);
countRows('7716719','path',['return','gap']);
body('cd304d7', "const operations=[['get','field']];let s='';for(const [op,field] of operations)s=op+field;return s;",
  "s=''\nfor op,field in [('get','field')]:\n    s=op+field\nreturn s", 'getfield');
body('c7678f4',"let s='';for(const [i,v] of ['state','time'].entries())s+=String(i)+v;return s;",
  "s=''\nfor i,v in enumerate(['state','time']):\n    s+=str(i)+v\nreturn s", '0state1time');
body('2297a8a',"let s=0;for(const [k,[lo,hi]] of Object.entries({x:[1,3]}))s+=hi-lo;return s;",
  "s=0\nfor k,(lo,hi) in {'x':(1,3)}.items():\n    s+=hi-lo\nreturn s", 2);
body('ca06152',"let s='';for(const {reason} of [{reason:'gap'}])s+=reason;return s;",
  "s=''\nfor row in [{'reason':'gap'}]:\n    s+=row['reason']\nreturn s", 'gap');
body('ae18940',"let s='';for(const [k,v] of new Map([['old','v']]))s+=k+v;return s;",
  "s=''\nfor k,v in {'old':'v'}.items():\n    s+=k+v\nreturn s",'oldv');
expression('2c5fd56', "Object.keys({nodes:2}).length>0", "len({'nodes':2}.keys())>0", true);
expression('1bdf78c', "Object.keys(Object.create(null)).length", "len(dict())", 0);
expression('21626ff', "'line' in {line:1}", "'line' in {'line':1}", true);
expression('c14caa5', "'line' in {file:'x'}", "'line' in {'file':'x'}", false);
expression('3c6233c', "new Set(['fn']).has('fn')", "'fn' in {'fn'}", true);
expression('1c4d89e', "[true,false].includes(true)", "True in [True,False]", true);
expression('e40db7c', "[1,2].includes(3)", "3 in [1,2]", false);
expression('049c93e', "['x'].includes('x')", "'x' in ['x']", true);
expression('5f9185b',"({native:'ok'})['native']", "{'native':'ok'}['native']", 'ok');
expression('717c304',"Object.hasOwn({count:0},'count')","'count' in {'count':0}",true);
expression('059c06f',"new Map([['file.py','source']]).get('file.py')","{'file.py':'source'}.get('file.py')",'source');
expression('5c559a0',"new Map([['result','Bool']]).get(String('result'))","{'result':'Bool'}.get(str('result'))",'Bool');
expression('7e987ff',"new Map(new Map([['old',1]])).get('old')","dict({'old':1}).get('old')",1);
expression('74defe2',"Array.from(new Map([['a.ts','code']]).keys())[0]","list({'a.ts':'code'}.keys())[0]",'a.ts');
expression('f1ca705',"new Map(new Map([['arg','v']])).get('arg')","dict({'arg':'v'})['arg']",'v');
expression('467a3cd',"new Map([['x','value']]).get('x')","{'x':'value'}.get('x')",'value');
expression('9e1734e',"new Map([['guard',true]]).get('guard')","{'guard':True}.get('guard')",true);
expression('f307920',"new Map([['old',1]]).has('old')","'old' in {'old':1}",true);
expression('2342b20',"new Map([['a',1],['b',2]]).size === ['a','b'].length","len({'a':1,'b':2}) == len(['a','b'])",true);
expression('f690411',"pathLabel({op:'var',value:'id'})","pathLabel(Node('var','id'))", 'id');
expression('84a4896',"bindOperation({op:'call',value:'debit'})","bindOperation(Node('call','debit'))",'debit');
expression('10e0fa1',"inspectNode({op:'typeof',value:'x'})","inspectNode(Node('typeof','x'))",true);
for (const [id, guard, decision] of [['a50c543',true,true],['42d4d53',true,false],['fe63067',false,true],['861ab02',false,false]]) {
  body(id, `const env=new Map([['x',1]]); const copied=new Map(env); copied.set('x',2); return env.get('x')===1 && (${guard} || ${decision});`,
    `env={'x':1}\ncopied=dict(env)\ncopied['x']=2\nreturn env['x']==1 and (${guard?'True':'False'} or ${decision?'True':'False'})`, guard || decision);
}
for (const [id, stage, artifact] of [['040c879',true,'model'],['e25ed8b',true,''],['5731b15',false,'check'],['0a35e35',false,'']]) {
  body(id,`const labels=${stage ? "new Map([['v','x']])" : 'undefined'};const fn={name:'verify'};return fn.name+'-'+(labels?'model':'check')+'${artifact}';`,
    `labels=${stage?"{'v':'x'}":"None"}\nfn={'name':'verify'}\nreturn fn['name']+'-'+('model' if labels is not None else 'check')+'${artifact}'`,
    'verify-'+(stage?'model':'check')+artifact);
}
expression('19b04a5',"({events:undefined as string[]|undefined}.events ?? []).length","len(None or [])",0);
expression('4d71560',"({facts:['a'] as string[]|undefined}.facts ?? []).length","len(['a'] or [])",1);
expression('56c0662',"[...new Set(['TypeError','TypeError'])].length","len(set(['TypeError','TypeError']))",1);
expression('d0f43f0',"['index','key'][0]","['index','key'][0]",'index');
expression('bad6351',"['old'][0]","['old'][0]",'old');
expression('d006e0c',"([{op:'var',value:'x'}][0]).value","[{'op':'var','value':'x'}][0]['value']",'x');
expression('2a2bd9a',"['numerator','denominator'][1]","['numerator','denominator'][1]",'denominator');
expression('64a6dde',"([{loc:'clause'}][0]).loc","[{'loc':'clause'}][0]['loc']",'clause');
expression('6e793fd',"['file','argv','options'][2]","['file','argv','options'][2]",'options');
expression('cd99d88',"['attr','value'][1]","['attr','value'][1]",'value');
expression('41a7c84',"['fp','sign','exp','frac'][0]==='fp'","['fp','sign','exp','frac'][0]=='fp'",true);
expression('4baf77a',"([{state:1},{state:2}][1]).state","[{'state':1},{'state':2}][1]['state']",2);
expression('b055016',"(()=>{const names=new Set<string>();function collect(row:{name:string}){names.add(row.name);} collect({name:'f'});return names.size;})()",
  "len({r['name'] for r in [{'name':'f'}]})",1);
expression('ab7444d',"({...{line:1}, ...{line:2}}).line","{**{'line':1},**{'line':2}}['line']",2);
expression('2201395',"({...{x:'entry'},...{x:'exit'}}).x","{**{'x':'entry'},**{'x':'exit'}}['x']",'exit');
expression('d92c6dd',"Object.fromEntries([['kind','String']]).kind","dict([('kind','String')])['kind']",'String');
expression('8525fdf',"Object.fromEntries(Object.keys({v:'input'}).map(k=>[k,'value'])).v","dict((k,'value') for k in {'v':'input'})['v']",'value');
expression('c3bf270',"Object.keys({source:'v'}).length===1","len({'source':'v'}.keys())==1",true);
expression('4d26b4d',"[...['first','last']].reverse()[0]","list(reversed([*['first','last']]))[0]",'last');
expression('cb6d3b7',"[{status:'gap'},{status:'reject'}].filter(p=>p.status==='reject').length","len([p for p in [{'status':'gap'},{'status':'reject'}] if p['status']=='reject'])",1);
expression('6ffcec8',"(false ? [] : ['require']).length","len([] if False else ['require'])",1);
expression('341b637',"false && ['src'].length ? 'src' : 'none'","'src' if False and len(['src']) else 'none'",'none');
expression('18eaa45',"('Seq'==='Seq' && undefined) || false","('Seq'=='Seq' and None) or False",false);
expression('650c960',"Object.values({left:['a'],right:['b']}).flatMap(v=>v).join('')","''.join(x for v in {'left':['a'],'right':['b']}.values() for x in v)",'ab');

frontend.frontendCases({add, expression, body});
engine.engineCases({add, expression, body});
