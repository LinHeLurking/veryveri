import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { extract } from '../dist/frontends/index.js';
import { compilerPredicateKinds } from '../dist/frontends/native.js';

const recorded = JSON.parse(
  readFileSync(new URL('./fixtures/unknowns/syntax-domains.json', import.meta.url)),
);
const cases = recorded.flatMap((row) => [
  row,
  ...(row.variants ?? []).map((variant) => ({ ...row, ...variant })),
]);
function program(row, py) {
  const { fragment } = row[py ? 'py' : 'ts'];
  if (row.group === 'module')
    return (py ? '"""@module sample"""\n' : '/** @module sample */\n') + fragment + '\n';
  if (row.group === 'annotation')
    return py
      ? `def sample(payload: ${fragment}):\n    return payload\n`
      : `function sample(payload: ${fragment}) { return payload; }\n`;
  if (row.group === 'statement' && row.domain.astClass === 'FunctionDef')
    return py
      ? `def sample(payload):\n    ${fragment}\n    return nested\n`
      : `function sample(payload: any) {\n  ${fragment}\n  return nested;\n}\n`;
  const prefix = py
    ? "def sample(payload):\n    marker = '🚦'; "
    : "function sample(payload:any) {\n  let assigned=0; const marker='🚦'; ";
  if (row.group === 'expression')
    return prefix + (py ? 'return ' + fragment + '\n' : 'return ' + fragment + ';\n}\n');
  const compound = row.domain.astClass === 'Other' && row.group === 'statement';
  if (py && compound) return "def sample(payload):\n    marker = '🚦'\n    " + fragment + '\n';
  return prefix + fragment + (py ? '\n' : '\n}\n');
}

const pythonOracle = `
import ast, json, sys
def kind(node, spec):
    expected=spec['astClass']
    if expected=='Other':
        return type(node).__name__ not in spec.get('excludedAstClasses',[])
    if type(node).__name__!=expected:
        return False
    for name,field in spec.get('fields',{}).items():
        value=getattr(node,name)
        if field['kind']=='Record' and not (isinstance(value,ast.AST) and kind(value,field)):
            return False
        if field['kind']=='Seq' and not isinstance(value,list): return False
        if field['kind']=='RuntimeTag' and (value is None or type(value) in (int,str,float,bool)): return False
        if field['kind'] in ('Int','String','Bool','Float64','Null') and type(value) is not {
            'Int':int,'String':str,'Bool':bool,'Float64':float,'Null':type(None)}[field['kind']]: return False
    return True
def locate(row):
    text,fragment,group=row['source'],row['fragment'],row['group']
    tree=ast.parse(text)
    if group=='module':
        selected=tree.body[-1]
    elif group=='expression':
        selected=tree.body[0].body[-1].value
    elif group=='annotation':
        selected=tree.body[0].args.args[0].annotation
    else:
        selected=next(n for n in tree.body[0].body if ast.get_source_segment(text,n)==fragment)
    assert ast.get_source_segment(text,selected)==fragment
    assert kind(selected,row['domain']), (type(selected).__name__, row)
    lines=text.splitlines()
    def col(line,utf8):
        prefix=lines[line-1].encode()[:utf8].decode()
        return len(prefix.encode('utf-16-le'))//2+1
    return [selected.lineno,col(selected.lineno,selected.col_offset),selected.end_lineno,col(selected.end_lineno,selected.end_col_offset)]
print(json.dumps([locate(row) for row in json.load(sys.stdin)]))
`;

function tsPosition(row, file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  let selected;
  const visit = (node) => {
    if (
      node.kind === ts.SyntaxKind[row.ts.kind] &&
      node.getText(sf) === row.ts.fragment &&
      // The identifier in the parameter list also spells "payload".
      (row.group !== 'expression' || node.getStart(sf) > text.indexOf('return '))
    )
      selected = node;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.ok(selected, 'TypeScript compiler node ' + row.ts.kind + ' for ' + row.id);
  if (row.tsDomain) {
    if (row.tsDomain.syntaxKind === 'other') assert.ok(!row.tsDomain.excludedKinds.includes(selected.kind));
    else assert.equal(selected.kind, row.tsDomain.syntaxKind);
  }
  // Declaration IR records a declarator (the binding and initializer) separately.
  if (row.group === 'statement' && ts.isVariableStatement(selected))
    selected = selected.declarationList.declarations[0];
  const start = sf.getLineAndCharacterOfPosition(selected.getStart(sf)),
    end = sf.getLineAndCharacterOfPosition(selected.end);
  return [start.line + 1, start.character + 1, end.line + 1, end.character + 1];
}

const positions = (loc) => [loc.line, loc.column, loc.endLine, loc.endColumn];
function atLocation(ir, wanted) {
  const hits = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.loc && positions(node.loc).every((n, i) => n === wanted[i])) hits.push(node);
    for (const value of Object.values(node)) visit(value);
  }
  visit(ir);
  return hits;
}

for (const py of [false, true])
  test((py ? 'Python' : 'TypeScript') + ' reproduces archived source-node domains', async (t) => {
    const ext = py ? 'py' : 'ts';
    const sourceFiles = cases.map((row, i) => [
      'node_' + i + '_' + row.id.slice(6, 13) + '.' + ext,
      program(row, py),
    ]);
    const inputs = new Map(sourceFiles);
    const reports = extract([...inputs.keys()], inputs);
    const pythonRanges = py
      ? JSON.parse(
          execFileSync('python3', ['-I', '-c', pythonOracle], {
            encoding: 'utf8',
            input: JSON.stringify(
              cases.map((row, i) => ({
                fragment: row.py.fragment,
                source: sourceFiles[i][1],
                domain: row.domain,
                group: row.group,
              })),
            ),
          }),
        )
      : undefined;
    for (const [i, row] of cases.entries())
      await t.test(row.label ? row.id + ' ' + row.label : row.id, () => {
        const [file, source] = sourceFiles[i],
          ir = reports[i];
        const range = py ? pythonRanges[i] : tsPosition(row, file, source);
        const { expected } = row[ext];
        assert.equal(ir.sourceVersion, createHash('sha256').update(source).digest('hex'));
        if (row.group === 'annotation') {
          const type = ir.functions[0].params[0].type;
          assert.equal(type.kind, expected);
          if (expected === 'Seq') assert.deepEqual(type.items, [{ kind: 'String' }]);
          return;
        }
        if (row.group === 'module') {
          assert.ok(ir.moduleSpec);
          const effects = ir.diagnostics.filter(
            (d) => d.message === 'Unbound executable statement at module scope',
          );
          assert.equal(effects.length, Number(expected), JSON.stringify(ir.diagnostics));
          if (expected) assert.deepEqual(positions(effects[0].loc), range);
          return;
        }
        const hits = atLocation(ir, range);
        assert.ok(
          hits.some((node) => (row.group === 'statement' ? node.kind : node.op) === expected),
          JSON.stringify({ range, expected, hits, fn: ir.functions[0]?.body }),
        );
        for (const item of hits) assert.equal(item.loc.version, ir.sourceVersion);
      });
  });

test('type alias and export declaration IR tests match the installed compiler for every SyntaxKind', () => {
  for (const name of ['isTypeAliasDeclaration', 'isExportDeclaration']) {
    const kinds = compilerPredicateKinds(name);
    assert.ok(kinds);
    for (let kind = 0; kind < ts.SyntaxKind.Count; kind++) {
      assert.equal(kinds.includes(kind), ts[name]({ kind }), name + ' on ' + ts.SyntaxKind[kind]);
    }
  }
});
