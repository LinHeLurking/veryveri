// Host-library inputs are constructed by the runtime oracle, outside the verified functions.
// In particular, the AST operations below consume actual compiler nodes with their methods and source positions.
export const tsPrelude = `import * as ts from 'typescript';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

const projectDefaults = { bounds: [0, 8] };
function caseSource(text: string) {
  return ts.createSourceFile('sample.ts', text, ts.ScriptTarget.ES2022, true);
}
function caseStatement(text: string) { return caseSource(text).statements[0]; }
function caseExpression(text: string) { return (caseStatement(text) as ts.ExpressionStatement).expression; }
function caseCoords(node: ts.Node): [number, number] { return [node.getStart(), node.end]; }
function caseRange(start: number, end: number) { return end - start; }
function caseNodeLoc(node: ts.Node) { return node.getStart(); }
function casePredicateName(node: ts.Identifier, locate = caseNodeLoc, renamed?: string) {
  const start = locate(node);
  return start === 0 && node.text === renamed ? 'result' : node.text;
}
function* caseWalk(nodes: ts.Node[]) { for (const node of nodes) yield node; }
function caseExpr(op: string, ...props: {value: string}[]) { return {op, ...props[0]}; }
function seenCount(key: string, seen = new Set<string>()) { seen.add(key); return seen.size; }
function checkedExpression() {
  const name = 'virtual.ts';
  const source = caseSource('42');
  const host = ts.createCompilerHost({noLib:true});
  host.getSourceFile = path => path === name ? source : undefined;
  const program = ts.createProgram([name], {noLib:true}, host);
  return [program.getTypeChecker(), (source.statements[0] as ts.ExpressionStatement).expression];
}`;

export const pyPrelude = `import ast
import copy
import hashlib
import io
import json
import tokenize
from pathlib import Path
from types import SimpleNamespace

project_defaults = {'bounds': [0, 8]}
def case_stmt(text): return ast.parse(text).body[0]
def case_expr(text): return ast.parse(text,mode='eval').body
def case_coords(node): return (node.col_offset,node.end_col_offset)
def case_range(start,end): return end-start
def case_node_loc(node): return node.col_offset
def case_predicate_name(node, locate=case_node_loc, renamed=None):
    start=locate(node)
    return 'result' if start==0 and node.id==renamed else node.id
def case_walk(nodes):
    for node in nodes:
        yield node
def case_field(op, **props): return dict(op=op, **props)
def seen_count(key, seen=frozenset()): return len(seen | {key})
`;

// Pin the first unmodeled operation in each open example. An unexpected change in the
// reason, including a completed proof, calls for reviewing that case's expectation.
function gapIndex(groups) {
  return new Map(groups.flatMap(([ids, reason]) => ids.split(' ').map(id => [id, reason])));
}
const typescriptGaps = gapIndex([
  ['141ad7c', /^OpaqueCall readFileSync: no verified summary$/],
  ['cdd751a 7fd8b31', /^Unknown variable projectDefaults$/],
  ['475d93b', /^Unsupported type Unknown at value$/],
  ['0d25228', /^Dynamic call target$/],
  ['ce55c71', /^OpaqueCall existsSync: no verified summary$/],
  ['f198655 5512c78 0aae189 9cf0165 9769a48 92d75d1 6d06ac5 5c07010 ' +
    '66bf7c4 7f9ccac 1db953b a719eca 13e6487 2860b8d', /^Unsupported type Unknown at node$/],
  ['ed91b5d 5bc3afe', /^Unverified argument type at call to [^:]+::caseExpr$/],
  ['634aaa9', /^Unsupported type Unknown at target$/],
  ['24b5fb9 0fd7c4a 77e2b24 151e744', /^OpaqueCall node\.getStart: no verified summary$/],
  ['56dcc38', /^Unsupported TypeScript expression SpreadElement$/],
  ['75354ab', /^OpaqueCall node\.diagnostics.push: no verified summary$/],
  ['3a15c5c cb0409c 3029d5e 7db29e0 3cb0bd6', /^Compiler node kind needs refinement$/],
  ['5397105', /^Unsupported type Unknown at kind$/],
  ['51da4a6', /^Unsupported type Unknown at project$/],
  ['03907b2 b952aac', /^OpaqueCall node\.getText: no verified summary$/],
  ['95eded8', /^OpaqueCall node\.expression.getText: no verified summary$/],
  ['af52e94', /^OpaqueCall JSON\.parse: no verified summary$/],
  ['8602d9c', /^Incomplete call summary for [^:]+::seenCount$/],
  ['564a119', /^OpaqueCall checker\.getTypeAtLocation: no verified summary$/],
  ['138d38a ddb449a', /^Unverified argument type at call to [^:]+::casePredicateName$/],
  ['eeff08b 0242745 1fc6168', /^Unverified argument type at call to [^:]+::caseNodeLoc$/],
]);

const pythonGaps = gapIndex([
  ['141ad7c 24b5fb9 56dcc38 75354ab ce55c71', /^dynamic call target or unsupported argument binding$/],
  ['cdd751a 7fd8b31', /^Unknown variable project_defaults$/],
  ['475d93b', /^Unsupported type Unknown at value$/],

  ['0d25228 f198655 5512c78 0aae189 9cf0165 9769a48 03907b2 b952aac ' +
    '0fd7c4a 95eded8 92d75d1 3029d5e 6d06ac5 151e744 5c07010 ' +
    '7db29e0 3cb0bd6 66bf7c4 2860b8d 7f9ccac 564a119 1db953b a719eca 13e6487', /^Unsupported type Unknown at node$/],
  ['3a15c5c', [/^ast\.parse needs concrete source text$/, /^Unsupported type Unknown at node$/]],
  ['77e2b24', [/^Unknown field col_offset$/, /^Unsupported type Unknown at node$/]],
  ['cb0409c', [/^Dictionary lookup needs a known string key$/, /^Unsupported type Unknown at node$/]],
  ['138d38a ddb449a', /^Missing argument locate at [^:]+::case_predicate_name$/],
  ['eeff08b 0242745 1fc6168', /^Unverified argument type at call to [^:]+::case_node_loc$/],
  ['ed91b5d 5bc3afe', /^unsupported positional or keyword arguments$/],
  ['634aaa9', /^Unsupported type Unknown at file$/],
  ['5397105', /^Unsupported type Unknown at kind$/],
  ['51da4a6', /^Unsupported type Unknown at project$/],
  ['af52e94', /^unsupported exception binding or class$/],
  ['8602d9c', /^Missing argument seen at [^:]+::seen_count$/],
]);

export function frontendCases(register) {
  function add(id, ts, py, input, expected, options = {}) {
    register.add(id, ts, py, input, expected, {tsGap:typescriptGaps.get(id), pyGap:pythonGaps.get(id), ...options});
  }
  function body(id, ts, py, expected, options) {
    add(id, ['',ts], ['',py], [], expected, options);
  }
  function expression(id, ts, py, expected, options) {
    body(id, 'return ' + ts + ';', 'return ' + py, expected, options);
  }
  add('141ad7c', ['path: string', "return JSON.parse(readFileSync(path, 'utf8')).schema_version;"],
    ['path: str', "return json.loads(Path(path).read_text(encoding='utf8'))['schema_version']"],
    ['evidence/snapshot.json'], 1);
  body('cdd751a', "const p='config.json'; const c=structuredClone(projectDefaults); if(p)c.bounds[0]=-3; return projectDefaults.bounds[0];",
    "p='config.json'\nc=copy.deepcopy(project_defaults)\nif p: c['bounds'][0]=-3\nreturn project_defaults['bounds'][0]", 0);
  body('7fd8b31', "const p=undefined; const c=structuredClone(projectDefaults); if(!p)return c.bounds[1]; return 0;",
    "p=None\nc=copy.deepcopy(project_defaults)\nif not p: return c['bounds'][1]\nreturn 0", 8);
  add('475d93b', ['value: unknown', "return JSON.stringify(value, (_k,item) => item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map(k=>[k,item[k]])) : item);"],
    ['value', "return json.dumps(value,sort_keys=True,separators=(',',':'))"], [{b:2,a:1}], '{"a":1,"b":2}',
    {guard:['',''],ensure:["typeof result === 'string' || result === undefined", "isinstance(result,str)"]});
  expression('c46cd94', "createHash('sha256').update(JSON.stringify({a:1,b:2})).digest('hex')",
    "hashlib.sha256(json.dumps({'b':2,'a':1},sort_keys=True,separators=(',',':')).encode()).hexdigest()",
    '43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777');
  add('4c31399', ['text: string', "return createHash('sha256').update(text).digest('hex');"],
    ['text: str', "return hashlib.sha256(text.encode('utf-8')).hexdigest()"], ['abc'],
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  add('b6b8231', ['path: string', 'return dirname(path);'], ['path: str', 'return str(Path(path).parent)'],
    ['archive/report.json'], 'archive');
  expression('ce55c71', "['tests/fixtures/missing-helper.py','src/frontends/python.py'].map(p=>p).find(p=>existsSync(p))",
    "next(p for p in ['tests/fixtures/missing-helper.py','src/frontends/python.py'] if Path(p).exists())", 'src/frontends/python.py');

  function astCase(id, tsType, tsBody, pyBody, tsArg, pyArg, expected, ensure, options={}) {
    // A typed TS compiler node has the same input restriction on its Python counterpart.
    const pyParam = tsType === 'ts.Identifier' ? 'node: ast.Name' :
      ['ts.Expression','ts.Statement'].includes(tsType) ? 'node: ast.AST' : 'node';
    add(id, ['node: ' + tsType, tsBody], [pyParam, pyBody], [], expected, {
      tsArguments: tsArg, pyArguments: pyArg, guard: ['', ''], ensure, ...options
    });
  }
  // A successful normal traversal yields its first node, with the same source position.
  astCase('0d25228', 'ts.SourceFile', 'return caseWalk([...node.statements]).next().value.getStart() === node.statements[0].getStart();',
    'return next(case_walk(node.body)).col_offset == node.body[0].col_offset',
    "caseSource('x; y;')", "ast.parse('x;y')", true);
  astCase('f198655','ts.SourceFile',
    "const first=node.statements[0]; return !!first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression);",
    'return bool(node.body) and isinstance(node.body[0], ast.Expr) and isinstance(node.body[0].value,ast.Constant) and isinstance(node.body[0].value.value,str)',
    "caseSource('\"doc\";')", "ast.parse('\"doc\"')", true, ["result === (node.statements.length > 0 && !!node.statements[0] && ts.isExpressionStatement(node.statements[0]) && ts.isStringLiteral(node.statements[0].expression))",
      'not result or len(node.body) > 0']);
  astCase('5512c78','any',
    'const raw=node.expression.getText(node.source); return raw.length >= node.expression.text.length;',
    'raw=ast.get_source_segment(node.source, node.expression)\nreturn len(raw)>=len(node.expression.value)',
    `({source:caseSource('"doc"'), expression:caseExpression('"doc"')})`,
    `SimpleNamespace(source='"doc"', expression=case_expr('"doc"'))`, true);
  body('ed91b5d', "const row=caseExpr('fieldInit',{value:'name'}); return row.op+' '+row.value;",
    "row=case_field('fieldInit', value='name')\nreturn row['op']+' '+row['value']", 'fieldInit name');
  add('634aaa9',['target: any, file: string','target.file=file; return target.file === file;'],
    ['target, file','target.file=file\nreturn target.file==file'], [],true,
    {guard:['',''],tsArguments:"{}, 'sample.ts'",pyArguments:"SimpleNamespace(), 'sample.py'"});
  astCase('0aae189','any', 'const line=Math.min(node.lines.length,Math.max(node.line,1)); return line>=1 && line<=node.lines.length;',
    'line=min(len(node.lines),max(node.line,1))\nreturn 1 <= line <= len(node.lines)',
    "({lines:['one','two'],line:9})", "SimpleNamespace(lines=['one','two'],line=9)",true, undefined, {guard:['node.lines.length > 0','len(node.lines) > 0']});
  astCase('24b5fb9','any','const pos=node.getStart(); return node.getSourceFile().getLineAndCharacterOfPosition(pos).character;',
    "return len('α+x'.encode('utf-8')[:node.col_offset].decode('utf-8'))",
    "caseExpression('α+x').right", "case_expr('α+x').right", 2,
    ['result >= 0','result >= 0']);
  astCase('56dcc38','ts.Node','return caseRange(...caseCoords(node));','return case_range(*case_coords(node))',
    "caseExpression('name')","case_expr('name')",4,['result >= 0','result >= 0']);
  astCase('75354ab','any',"node.diagnostics.push({message:'gap',loc:2});return node.diagnostics.at(-1).message;",
    "node.diagnostics.append(dict(message='gap',loc=2))\nreturn node.diagnostics[-1]['message']",
    '({diagnostics:[]})','SimpleNamespace(diagnostics=[])','gap');
  astCase('9cf0165','any','if(node.tree===null)return 0;return node.tree.statements.length;',
    'if node.tree is None: return 0\nreturn len(node.tree.body)',
    "({tree:caseSource('const x=1;')})", "SimpleNamespace(tree=ast.parse('x=1'))",1,['result >= 0','result >= 0']);
  astCase('9769a48','any','node.functions={};node.records={};return Object.keys(node.functions).length+Object.keys(node.records).length;',
    'node.functions={}\nnode.records={}\nreturn len(node.functions)+len(node.records)',
    '({})','SimpleNamespace()',0);
  astCase('3a15c5c','any',
    "return ts.isStringLiteral(node) && ts.isIdentifier(caseExpression(node.text));",
    "return isinstance(node,ast.Constant) and isinstance(node.value,str) and isinstance(ast.parse(node.value,mode='eval').body,ast.Name)",
    `caseExpression('"Name"')`, `case_expr('"Name"')`,true,
    ["!result || ts.isStringLiteral(node)","not result or isinstance(node,ast.Constant)"]);
  add('5397105',['kind:any','return kind === "Union" ? "Option" : kind;'],
    ['kind','return "Option" if kind=="Union" else kind'],['Union'],'Option');
  add('51da4a6',['lowerer:any, project:any','lowerer.project=project;return lowerer.project.id===project.id;'],
    ['lowerer, project','lowerer.project=project\nreturn lowerer.project.id==project.id'],[],true,
    {guard:['',''],tsArguments:"{}, {id:'project'}",pyArguments:"SimpleNamespace(), SimpleNamespace(id='project')"});
  astCase('03907b2','any',
    "const raw=node.getText();const head=raw.split('.')[0];return head==='pkg' ? raw : '';",
    "raw=ast.unparse(node)\nhead=raw.partition('.')[0]\nreturn raw if head=='pkg' else ''",
    "caseExpression('pkg.fn')","case_expr('pkg.fn')",'pkg.fn',
    ["result === '' || result.startsWith('pkg')","result == '' or result.startswith('pkg')"]);
  astCase('b952aac','any',
    "const name=node.getText();return name.startsWith('builtins.') ? name.slice(9) : '';",
    "name=ast.unparse(node)\nreturn name[9:] if name.startswith('builtins.') else ''",
    "caseExpression('builtins.ValueError')","case_expr('builtins.ValueError')",'ValueError',
    ["result === '' || 'builtins.' + result === node.getText()", "result == '' or 'builtins.'+result == ast.unparse(node)"]);
  astCase('0fd7c4a','any',"const loc=node.getStart();const row={reason:'unsupported',loc};return row.loc;",
    "loc=node.col_offset\nrow={'reason':'unsupported','loc':loc}\nreturn row['loc']",
    "caseExpression(' (x)')","case_expr('(x)')",1,['result >= 0','result >= 0']);
  astCase('77e2b24','any',
    "const loc=node.getStart();return ts.isNumericLiteral(node) ? {op:'int',loc}.op : 'unsupported';",
    "loc=node.col_offset\nreturn dict(op='int',loc=loc)['op'] if isinstance(node,ast.Constant) and type(node.value) is int else 'unsupported'",
    "caseExpression('123')","case_expr('123')",'int',
    ["result === 'int' || result === 'unsupported'", "result == 'int' or result == 'unsupported'"]);
  astCase('95eded8','any',"return node.expression.getText();",'return ast.unparse(node.func)',
    "caseExpression('pkg.run(x)')","case_expr('pkg.run(x)')",'pkg.run',
    ['result.length > 0','len(result) > 0']);
  body('5bc3afe',"const row=caseExpr('fieldInit',{value:'name'});return row.value;",
    "return case_field('fieldInit',value='name')['value']",'name');
  astCase('cb0409c','any',
    "if(ts.isIdentifier(node))return node.text==='value'?'String':'Unknown';return 'Unknown';",
    "if isinstance(node,ast.Name): return {'value':'String'}.get(node.id,'Unknown')\nreturn 'Unknown'",
    "caseExpression('value')","case_expr('value')",'String',
    ["result === 'String' || result === 'Unknown'", "result == 'String' or result == 'Unknown'"]);
  body('af52e94',"try { JSON.parse('('); return false; } catch(error) { return error instanceof SyntaxError; }",
    "try:\n    ast.parse('(',mode='eval')\n    return False\nexcept (SyntaxError,ValueError) as error:\n    return isinstance(error,SyntaxError)",true);
  astCase('92d75d1','any',"return !!node && node.text.includes('@contract');",
    "return node is not None and '@contract' in node.value",`caseExpression('"@contract"')`,`case_expr('"@contract"')`,true,
    ["!result || node !== null", "not result or node is not None"]);
  astCase('3029d5e','any',"return ts.isCallExpression(node.expression);","return isinstance(node.value,ast.Call)",
    "caseStatement('run();')","case_stmt('run()')",true,["result === ts.isCallExpression(node.expression)","result == isinstance(node.value,ast.Call)"]);
  astCase('6d06ac5','any','return node.name.text;','return node.name',
    "caseStatement('function walk() {}')","case_stmt('def walk(): pass')",'walk',['result.length > 0','len(result) > 0']);
  astCase('151e744','any',"const loc=node.getStart();return {kind:'return',loc}.loc;",
    "loc=node.col_offset\nreturn dict(kind='return',loc=loc)['loc']",
    "caseStatement('return 1;')","case_stmt('return 1')",0,['result >= 0','result >= 0']);
  astCase('5c07010','any',"return node.fn.name.text;","return node.fn.name",
    "({fn:caseStatement('function emit() {}')})","SimpleNamespace(fn=case_stmt('def emit(): pass'))",'emit',
    ['result.length > 0','len(result) > 0']);
  astCase('7db29e0','any',"return ts.isLiteralExpression(node) || ts.isArrayLiteralExpression(node) && node.elements.length===0;",
    "return isinstance(node,ast.Constant) or isinstance(node,ast.Tuple) and not node.elts",
    "caseExpression('[]')","case_expr('()')",true,
    ["!result || ts.isLiteralExpression(node) || ts.isArrayLiteralExpression(node)", "not result or isinstance(node,ast.Constant) or isinstance(node,ast.Tuple)"]);
  astCase('3cb0bd6','any',"return !ts.isImportDeclaration(node) && !ts.isEmptyStatement(node);",
    "return not isinstance(node,(ast.Import,ast.ImportFrom,ast.Pass))",`caseStatement('import "m";')`,"case_stmt('import m')",false,
    ["!ts.isImportDeclaration(node) || !result","not isinstance(node,ast.Import) or not result"]);

  expression('8602d9c', "seenCount('type')", "seen_count('type')", 1);
  astCase('e5d54f9','ts.Expression',
    "return ts.isPropertyAccessExpression(node) && !node.questionDotToken ? node.name.text : '';",
    "return node.attr if isinstance(node,ast.Attribute) else ''",
    "caseExpression('root.child')","case_expr('root.child')",'child',
    ["result === (ts.isPropertyAccessExpression(node) && !node.questionDotToken ? node.name.text : '')", "result == (node.attr if isinstance(node,ast.Attribute) else '')"]);
  astCase('06e13a2','ts.Expression',
    "if(ts.isIdentifier(node)) return node.text;return node.kind===ts.SyntaxKind.ThisKeyword ? 'this' : '';",
    "if isinstance(node,ast.Name): return 'this' if node.id=='self' else node.id\nreturn ''",
    "caseExpression('this')","case_expr('self')",'this',
    ["result === (ts.isIdentifier(node) ? node.text : node.kind === ts.SyntaxKind.ThisKeyword ? 'this' : '')","result == (('this' if node.id == 'self' else node.id) if isinstance(node,ast.Name) else '')"]);
  expression('f01bcbc',"ts.ScriptTarget.ES2022 > ts.ScriptTarget.ES5",
    "ast.parse('match x:\\n    case 1: pass',feature_version=(3,10)).body[0].__class__.__name__ == 'Match'",true);
  astCase('66bf7c4','any','let bindings=0;for(const stmt of node.statements) if(ts.isFunctionDeclaration(stmt))bindings++;return bindings;',
    'count=0\nfor stmt in node.body:\n    if isinstance(stmt,ast.FunctionDef): count+=1\nreturn count',
    "caseSource('function f(){}; const x=1;')","ast.parse('def f(): pass\\nx=1')",1,['result >= 0','result >= 0']);
  astCase('2860b8d','any',
    "const declaration=node.symbol?.declarations?.[0];return !!declaration && ts.isImportDeclaration(declaration);",
    "decls=getattr(node,'declarations',None)\ndeclaration=decls[0] if decls else None\nreturn isinstance(declaration,ast.Import)",
    `({symbol:{declarations:[caseStatement('import "typescript";')]}})`,"SimpleNamespace(declarations=[case_stmt('import ast')])",true,
    ["!result || node.symbol !== undefined","not result or node.declarations is not None"]);
  astCase('7f9ccac','any',
    "const annotation=node.type;return !!annotation && ts.isTypeReferenceNode(annotation) && ts.isQualifiedName(annotation.typeName) ? annotation.typeName.right.text : '';",
    "ann=node.annotation\nreturn ann.attr if isinstance(ann,ast.Attribute) else ''",
    "caseStatement('function f(x:ts.Node) {}').parameters[0]","case_stmt('def f(x: ast.AST): pass').args.args[0]",'Node',
    ["result === '' || node.type !== undefined","result == '' or node.annotation is not None"],{pyExpected:'AST'});
  add('564a119',['checker: ts.TypeChecker, node: ts.Expression',
    "const type=checker.getTypeAtLocation(node);return checker.typeToString(type)==='42';"],
    ['node',"return type(ast.literal_eval(node)).__name__ == 'int'"],[],true,
    {guard:['',''],tsArguments:"...checkedExpression()",pyArguments:"case_expr('42')",
      ensure:["typeof result === 'boolean'","isinstance(result,bool)"]});
  astCase('138d38a','ts.Identifier',"return casePredicateName(node,undefined,'answer');",
    "return case_predicate_name(node,renamed='answer')","caseExpression('answer')","case_expr('answer')",'result',
    ["result === 'result' || result === node.text","result == 'result' or result == node.id"]);
  astCase('ddb449a','ts.Identifier','return casePredicateName(node);','return case_predicate_name(node)',
    "caseExpression('name')","case_expr('name')",'name',["result === node.text","result == node.id"]);

  function trailing(id, tsText, pyText) {
    const tsArg = `({source:caseSource(${JSON.stringify(tsText)}),op:'call'})`;
    const pyArg = `SimpleNamespace(source=${JSON.stringify(pyText)},op='call')`;
    astCase(id,'any',
      "if(node.op!=='call')return 0;const stmt=node.source.statements[0];const ranges=ts.getTrailingCommentRanges(node.source.text,stmt.end) ?? []; return ranges.length;",
      "if node.op!='call': return 0\nreturn sum(1 for tok in tokenize.generate_tokens(io.StringIO(node.source).readline) if tok.type==tokenize.COMMENT)",
      tsArg, pyArg, 1, ['result >= 0', 'result >= 0']);
  }
  trailing('1db953b','let x=f(); // @verify assume: pure','x=f() # @verify assume: pure');
  trailing('a719eca','f(); // @verify assume: pure','f() # @verify assume: pure');
  function statementPosition(id, tsInput, pyInput, offset) {
    astCase(id,'ts.Statement','return caseNodeLoc(node);','return case_node_loc(node)',
      `caseStatement(${JSON.stringify(tsInput)})`,pyInput,offset,['result >= 0','result >= 0']);
  }
  statementPosition('eeff08b','function f() {}',"case_stmt('def f(): pass')",0);
  statementPosition('0242745',' const x=1;', "ast.parse('if True:\\n x=1').body[0].body[0]",1);
  statementPosition('1fc6168','  return 0;', "ast.parse('if True:\\n  return 0').body[0].body[0]",2);
  astCase('13e6487','any','const {owner,declaration}=node.binding;return owner===declaration;',
    "binding=node.binding\nreturn binding['owner'] is binding['declaration']",
    "(()=>{const n=caseStatement('function f(){}');return {binding:{owner:n,declaration:n}}})()",
    "(lambda n: SimpleNamespace(binding={'owner':n,'declaration':n}))(case_stmt('def f(): pass'))",true,
    ["result === (node.binding.owner === node.binding.declaration)", "result == (node.binding['owner'] is node.binding['declaration'])"]);
  astCase('4422ea3','ts.Expression',
    "return ts.isPrefixUnaryExpression(node) && node.operator===ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand);",
    "return isinstance(node,ast.UnaryOp) and isinstance(node.op,ast.USub) and isinstance(node.operand,ast.Constant)",
    "caseExpression('-1')","case_expr('-1')",true,
    ["result === (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand))","result == (isinstance(node,ast.UnaryOp) and isinstance(node.op,ast.USub) and isinstance(node.operand,ast.Constant))"]);
  astCase('403e843','ts.Expression',
    "return [ts.SyntaxKind.TrueKeyword,ts.SyntaxKind.FalseKeyword,ts.SyntaxKind.NullKeyword].includes(node.kind);",
    "return isinstance(node,ast.Constant) and (node.value is None or isinstance(node.value,bool))",
    "caseExpression('true')","case_expr('True')",true,
    ["result === (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword)",
      "result == (isinstance(node,ast.Constant) and (node.value is None or isinstance(node.value,bool)))"]);
  astCase('2de0bcc','ts.Statement',
    "if(ts.isInterfaceDeclaration(node))return false;return ts.isClassDeclaration(node);",
    "if isinstance(node,ast.AnnAssign): return False\nreturn isinstance(node,ast.ClassDef)",
    "caseStatement('class State {}')","case_stmt('class State: pass')",true,
    ["result === ts.isClassDeclaration(node)", "result == isinstance(node,ast.ClassDef)"]);
  astCase('1559d06','ts.Statement',
    "if(ts.isInterfaceDeclaration(node))return false;return ts.isExpressionStatement(node);",
    "if isinstance(node,ast.AnnAssign): return False\nreturn isinstance(node,ast.Expr)",
    "caseStatement('interface Scope {}')","case_stmt('x: Scope')",false,
    ["result === ts.isExpressionStatement(node)","result == isinstance(node,ast.Expr)"]);
}
