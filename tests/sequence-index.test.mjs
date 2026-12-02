import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { analyze } from './helpers/analysis.mjs';

// Frozen self-check coverage rows. Each reduction retains the operation using the indexed value.
const text = (s, loc = 1) => ({ text: s, loc });
const probes = [
  [
    'cf9a82c',
    'command',
    false,
    "const [command]=xs; return command ?? 'help';",
    "return xs[0] if xs else 'help'",
    ['check'],
    'check',
  ],
  [
    '1d3fe91',
    'contractField',
    true,
    "const base=xs[0]; return base?.text ?? 'Unknown';",
    "return xs[0].text if xs else 'Unknown'",
    [text('Record')],
    'Record',
  ],
  [
    'e5e8c4b',
    'contractOperand',
    true,
    "return xs[0]?.text === 'Int';",
    "return bool(xs) and xs[0].text == 'Int'",
    [text('Int')],
    true,
  ],
  [
    'f14116a',
    'pathName',
    true,
    "const base=xs[0];return base ? base.text+'.value' : '';",
    "return xs[0].text+'.value' if xs else ''",
    [text('root')],
    'root.value',
  ],
  [
    '4c6cf3a',
    'display',
    false,
    "if(xs.length!==2)return '';return (xs[0] ?? '')+' + '+(xs[1] ?? '');",
    "return xs[0]+' + '+xs[1] if len(xs)==2 else ''",
    ['a', 'b'],
    'a + b',
  ],
  [
    '6e793fd',
    'processArguments',
    false,
    "const [file,argv,opts]=xs;return xs.length===3 && file==='file' && argv==='argv' && opts==='options';",
    "return len(xs)==3 and xs[0]=='file' and xs[1]=='argv' and xs[2]=='options'",
    ['file', 'argv', 'options'],
    true,
  ],
  [
    '7ab059f',
    'conjunction',
    false,
    "return xs.length>1 ? '(and '+xs.join(' ')+')' : (xs[0] ?? 'true');",
    "return '(and '+' '.join(xs)+')' if len(xs)>1 else (xs[0] if xs else 'true')",
    [],
    'true',
  ],
  [
    '4399a09',
    'disjunction',
    false,
    "return xs.length>1 ? '(or '+xs.join(' ')+')' : (xs[0] ?? 'false');",
    "return '(or '+' '.join(xs)+')' if len(xs)>1 else (xs[0] if xs else 'false')",
    ['x'],
    'x',
  ],
  [
    '2a2bd9a',
    'division',
    true,
    "return (xs[1]?.text ?? '?')+' != 0';",
    "return (xs[1].text if len(xs)>1 else '?')+' != 0'",
    [text('n'), text('d')],
    'd != 0',
  ],
  [
    '64a6dde',
    'clauseLocation',
    true,
    'return xs[0]?.loc ?? 0;',
    'return xs[0].loc if xs else 0',
    [text('require', 7)],
    7,
  ],
  [
    '8bb6954',
    'attribute',
    false,
    "return xs.length===2 && xs[0]==='attr' && (xs[1] ?? '').startsWith('\"');",
    `return len(xs)==2 and xs[0]=='attr' and xs[1].startswith('"')`,
    ['attr', '"ok"'],
    true,
  ],
  [
    'b106c6b',
    'modelValue',
    false,
    "return xs[0]==='fp' && xs.length===4;",
    "return bool(xs) and xs[0]=='fp' and len(xs)==4",
    ['fp', 'sign', 'exp', 'frac'],
    true,
  ],
  [
    'e9de23d',
    'updateBase',
    true,
    "return xs.length>0 && xs[0]?.text==='base';",
    "return len(xs)>0 and xs[0].text=='base'",
    [text('base')],
    true,
  ],
  [
    'd3336d3',
    'methodReceiver',
    true,
    "const [receiver,...params]=xs; return receiver?.text==='map' && params.length===1;",
    "return bool(xs) and xs[0].text=='map' and len(xs[1:])==1",
    [text('map'), text('callback')],
    true,
  ],
];

for (const py of [false, true])
  test('frozen symbolic index obligations in ' + (py ? 'Python' : 'TypeScript'), async (t) => {
    const prelude = py
      ? 'from dataclasses import dataclass\n@dataclass(frozen=True)\nclass Arg:\n    text:str\n    loc:int'
      : 'interface Arg {readonly text:string;readonly loc:number}';
    const functions = probes.map(([, name, records, tsBody, pyBody, , out]) => {
      const tag = typeof out;
      return py
        ? `def ${name}(xs:list[${records ? 'Arg' : 'str'}]):\n    """@contract\n    ensure isinstance(result,${{ boolean: 'bool', string: 'str', number: 'int' }[tag]})\n    """\n    ${pyBody}`
        : `/** @contract\n * ensure typeof result === '${tag}'\n */\nfunction ${name}(xs:${records ? 'Arg' : 'string'}[]){${tsBody}}`;
    });
    const source = [prelude, ...functions].join('\n\n');
    const invocation = probes
      .map(([, name, records, , , input]) => {
        const json = JSON.stringify(input);
        return name + '(' + (py && records ? '[Arg(**r) for r in ' + json + ']' : json) + ')';
      })
      .join(',');
    const output = py
      ? JSON.parse(
          execFileSync('python3', ['-I', '-'], {
            input: source + '\nimport json\nprint(json.dumps([' + invocation + ']))',
            encoding: 'utf8',
          }),
        )
      : JSON.parse(
          vm.runInNewContext(
            ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText +
              '\nJSON.stringify([' +
              invocation +
              '])',
          ),
        );
    const of = await analyze(source, py ? 'sequences.py' : 'sequences.ts');
    for (const [i, [id, name, , , , , expected]] of probes.entries())
      await t.test(id + ' ' + name, () => {
        assert.equal(output[i], expected);
        const rows = of(name);
        assert.ok(
          rows.some((r) => r.policy_result === 'satisfied'),
          JSON.stringify(rows.map((r) => r.coverage_gaps)),
        );
        assert.ok(
          !rows.some((r) => r.policy_result === 'violated'),
          JSON.stringify(rows.map((r) => r.counterexample)),
        );
        const gaps = rows.flatMap((r) => r.coverage_gaps);
        assert.ok(
          !gaps.includes('Unsupported sequence or index type') &&
            !gaps.includes('Index needs a known sequence shape and index or record key'),
          JSON.stringify(gaps),
        );
        assert.ok(
          gaps.some((g) => /custom Python indexing|proxy trap|custom iteration/.test(g)),
          JSON.stringify(gaps),
        );
      });
  });

test('sparse, repeated and out-of-range reads keep replayable witnesses', async () => {
  const tsRows = await analyze(`/** @contract
 * ensure result === false
 */
function hole(xs:string[]){return xs.length===1 && xs[0]===undefined;}
/** @contract
 * ensure result === false
 */
function wrong(xs:string[]){return xs.length===2 && xs[1]==='match';}
/** @contract
 * ensure result === true
 */
function repeated(xs:string[],i:number){return xs[i]===xs[i];}
/** @contract
 * ensure result === true
 */
function negative(xs:string[]){return xs[-1]===undefined;}`);
  const hole = tsRows('hole').find((r) => r.counterexample)?.counterexample;
  assert.deepEqual(hole?.inputs.xs, [{ type: 'hole' }]);
  const sparse = hole.inputs.xs.slice();
  delete sparse[0];
  assert.equal(sparse.length === 1 && sparse[0] === undefined, hole.result);
  const match = tsRows('wrong').find((r) => r.counterexample)?.counterexample;
  assert.equal(match?.inputs.xs.length, 2);
  assert.equal(match.inputs.xs[1] === 'match', match.result);
  for (const name of ['negative', 'repeated']) {
    const rows = tsRows(name);
    assert.ok(rows.some((r) => r.policy_result === 'satisfied'));
    assert.ok(!rows.some((r) => r.counterexample));
  }
  const py = await analyze(
    `def repeated(xs:list[str],i:int):
    """@contract
    ensure result == True
    """
    try: return xs[i] == xs[i]
    except IndexError: return True
def alias(xs:list[str]):
    """@contract
    ensure result == True
    """
    try: return xs[-1] == xs[len(xs)-1]
    except IndexError: return True
def wrong(xs:list[str]):
    """@contract
    ensure result == False
    """
    try: return xs[-1]=='match'
    except IndexError: return False
def missing(xs:list[str]):
    """@contract
    ensure result == False
    """
    try:
        xs[1]
        return False
    except IndexError: return True`,
    'negative.py',
  );
  for (const name of ['repeated', 'alias']) {
    assert.ok(py(name).some((r) => r.policy_result === 'satisfied'));
    assert.ok(!py(name).some((r) => r.counterexample));
  }
  const last = py('wrong').find((r) => r.counterexample)?.counterexample;
  const short = py('missing').find((r) => r.counterexample)?.counterexample;
  assert.equal(last?.inputs.xs.at(-1), 'match');
  assert.ok(short?.inputs.xs.length < 2);
  assert.equal(short.result, true);
});

test('large witnesses describe all other positions with a fill value', async () => {
  const of = await analyze(
    `def tail(xs:list[str]):
    """@contract
    ensure result == False
    """
    return len(xs)==129 and xs[-1]=='end'`,
    'large.py',
  );
  const bad = of('tail').find((r) => r.counterexample)?.counterexample;
  const { length, entries, fill } = bad.inputs.xs;
  assert.equal(length, 129);
  const values = Array(length).fill(fill);
  for (const [index, item] of Object.entries(entries)) values[Number(index)] = item;
  assert.equal(values.length === 129 && values.at(-1) === 'end', bad.result);
});

test('Python out-of-range and invalid-type indexing raise different exceptions', async () => {
  const of = await analyze(
    `def checked(xs:list[str],i:float):
    """@contract
    ensure result == True
    """
    try:
        xs[i]
        return False
    except TypeError: return True
    except IndexError: return False`,
    'exception.py',
  );
  const rows = of('checked');
  assert.ok(rows.some((r) => r.policy_result === 'satisfied'));
  assert.ok(
    rows.some((r) => r.coverage_gaps.includes('Sequence access may invoke a custom Python indexing method')),
  );
  assert.ok(!rows.some((r) => r.counterexample));
});

test('symbolic index contracts reuse ordinary reads inside closures in both languages', async () => {
  const tsRows = await analyze(`/** @contract
 * require index === 1 && locals.length > 1
 * ensure result === locals[index]
 */
function capture(locals:string[],index:number){const arg=(i:number)=>locals[i];return arg(index);}`);
  const pyRows = await analyze(
    `def capture(locals:list[str],index:int):
    """@contract
    require index == 1 and len(locals) > 1
    ensure result == locals[index]
    """
    arg=lambda i:locals[i]
    return arg(index)`,
    'capture.py',
  );
  for (const rows of [tsRows('capture'), pyRows('capture')]) {
    assert.ok(rows.some((r) => r.policy_result === 'satisfied'));
    assert.ok(!rows.some((r) => r.counterexample));
    assert.ok(
      rows.some((r) => r.coverage_gaps.some((g) => /custom Python indexing method|proxy trap/.test(g))),
    );
  }
});

test('a sparse boolean array can contribute three distinct Set elements', async () => {
  const of = await analyze(`/** @contract
 * ensure result <= 2
 */
function cardinality(xs:boolean[]){return new Set(xs).size;}`);
  const bad = of('cardinality').find((r) => r.counterexample)?.counterexample;
  assert.ok(bad);
  const xs = [...bad.inputs.xs];
  for (const [i, v] of xs.entries()) if (v?.type === 'hole') delete xs[i];
  assert.equal(new Set(xs).size, 3);
});

test('a Python null index reports TypeError, including on an empty sequence', async () => {
  const of = await analyze(
    `def untyped(xs:list[str]):
    """@contract
    ensure result == True
    """
    try:
        xs[None]
        return False
    except TypeError: return True`,
    'invalid.py',
  );
  const rows = of('untyped');
  assert.ok(rows.some((r) => r.policy_result === 'satisfied'));
  assert.ok(!rows.some((r) => r.counterexample));
});

for (const py of [false, true])
  test('symbolic string joins for all and any in ' + (py ? 'Python' : 'TypeScript'), async () => {
    const functions = ['all', 'any'].map((name) => {
      const [op, identity] = name === 'all' ? ['and', 'true'] : ['or', 'false'];
      return py
        ? `def ${name}(xs:list[str]) -> str:
    """@contract
    require len(xs) > 1
    ensure result != '(${op} x)'
    ensure result.startswith('(${op} ') and result.endswith(')')
    """
    return '(${op} '+' '.join(xs)+')' if len(xs)>1 else (xs[0] if xs else '${identity}')`
        : `/** @contract
 * require xs.length > 1
 * ensure result !== '(${op} x)'
 * ensure result.startsWith('(${op} ') && result.endsWith(')')
 */
function ${name}(xs:string[]){return xs.length>1?'(${op} '+xs.join(' ')+')':(xs[0]??'${identity}');}`;
    });
    const scenarios = [
      ['four', "xs.join('::')", "'::'.join(xs)", 'a::::b::c', 4],
      ['overlap', "xs.join('aa')", "'aa'.join(xs)", 'baaaaaac', 4],
      ['emptySeparator', "xs.join('')", "''.join(xs)", 'abcdef', 137],
    ];
    for (const [name, tsExpr, pyExpr, expected, n] of scenarios)
      functions.push(
        py
          ? `def ${name}(xs:list[str]) -> str:
    """@contract
    require len(xs) == ${n}
    ensure result != '${expected}'
    """
    return ${pyExpr}`
          : `/** @contract
 * require xs.length === ${n}
 * ensure result !== '${expected}'
 */
function ${name}(xs:string[]){return ${tsExpr};}`,
      );
    const of = await analyze(functions.join('\n\n'), py ? 'join.py' : 'join.ts');
    const custom = py
      ? 'Joining a sequence may invoke a custom Python iterator'
      : 'Joining an array may invoke a getter, a proxy trap or a custom join method';
    for (const name of ['all', 'any']) {
      const rows = of(name);
      assert.ok(rows.some((r) => r.policy_result === 'satisfied'));
      assert.deepEqual([...new Set(rows.flatMap((r) => r.coverage_gaps))], [custom]);
      assert.ok(!rows.some((r) => r.counterexample));
    }
    for (const [name, , , expected, n] of scenarios) {
      const cex = of(name).find((r) => r.counterexample)?.counterexample;
      assert.ok(cex, JSON.stringify(of(name)));
      const snapshot = cex.inputs.xs;
      const xs = Array.isArray(snapshot) ? [...snapshot] : Array(snapshot.length).fill(snapshot.fill);
      if (!Array.isArray(snapshot)) for (const [i, v] of Object.entries(snapshot.entries)) xs[Number(i)] = v;
      for (const [i, v] of xs.entries()) if (v?.type === 'hole') delete xs[i];
      assert.equal(xs.length, n);
      const sep = name === 'four' ? '::' : name === 'overlap' ? 'aa' : '';
      const actual = py
        ? JSON.parse(
            execFileSync(
              'python3',
              ['-I', '-c', 'import json,sys; sep,xs=json.load(sys.stdin);print(json.dumps(sep.join(xs)))'],
              { encoding: 'utf8', input: JSON.stringify([sep, xs]) },
            ),
          )
        : xs.join(sep);
      assert.equal(actual, expected);
      assert.equal(actual, cex.result);
    }
  });

test('joins preserve source holes and Python rejects non-string items', async () => {
  const tsRows = await analyze(`/** @contract
 * ensure result === 'a::::'
 */
function holes(){return ['a',,null,undefined,''].join(':');}
/** @contract
 * ensure result === 'a,b'
 */
function defaultSeparator(){return ['a','b'].join(undefined);}`);
  assert.ok(tsRows('holes').length && tsRows('defaultSeparator').length);
  assert.ok(tsRows('holes').every((r) => r.completion && r.policy_result === 'satisfied'));
  assert.ok(tsRows('defaultSeparator').every((r) => r.completion && r.policy_result === 'satisfied'));
  const pyRows = await analyze(
    `def invalid():
    """@contract
    ensure result == True
    """
    try: ' '.join(['a',None])
    except TypeError: return True
    return False`,
    'invalid-join.py',
  );
  assert.ok(
    pyRows('invalid').length &&
      pyRows('invalid').every((r) => r.completion && r.policy_result === 'satisfied'),
  );
});

test('joint observations of a joined tail keep their own residual in both languages', async () => {
  const tsRows = await analyze(`/** @contract
 * require xs.length > 2
 * ensure result === true
 */
function changed(xs:string[]){ return xs.join(' ')===xs.join('-');}
/** @contract
 * require xs.length > 2
 * ensure result === true
 */
function tail(xs:string[]){const joined=xs.join(','); return joined===xs[1];}`);
  const pyRows = await analyze(
    `def changed(xs:list[str]):
    """@contract
    require len(xs)>2
    ensure result == True
    """
    return ' '.join(xs)=='-'.join(xs)
def tail(xs:list[str]):
    """@contract
    require len(xs)>2
    ensure result == True
    """
    joined=','.join(xs)
    return joined==xs[1]`,
    'joint.py',
  );
  for (const of of [tsRows, pyRows]) {
    for (const [name, gap] of [
      ['changed', 'different separators'],
      ['tail', 'Reading a joined symbolic tail'],
    ]) {
      const rows = of(name);
      assert.ok(
        rows.some((r) => r.coverage_gaps.some((g) => g.includes(gap))),
        name + JSON.stringify(rows),
      );
      assert.ok(!rows.some((r) => r.counterexample));
    }
  }
});
