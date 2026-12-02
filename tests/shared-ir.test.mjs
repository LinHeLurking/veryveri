import assert from 'node:assert/strict';
import test from 'node:test';
import { extract } from '../dist/frontends/index.js';
import { evalExpr } from '../dist/function/values.js';
import { analyze, proved } from './helpers/analysis.mjs';

const ts = `import { Buffer as Bytes } from 'node:buffer';
/** @contract
 * ensure result === (text || "empty")
 */
function choose(text:string) { return text || "empty"; }
/** @contract
 * ensure result === true
 */
function integral(n:number) { return Number.isInteger(n); }
/** @contract
 * ensure result === 6
 */
function width() { return Bytes.from('a😀', 'utf16le').length; }
/** @contract
 * ensure result === '{"b":2,"a":"é"}'
 */
function dump() { return JSON.stringify({b:2,a:'é'}); }`;
const py = `import json
def choose(text:str):
    """@contract
    ensure result == (text or "empty")
    """
    return text or "empty"

def integral(n:float):
    """@contract
    ensure result == True
    """
    return n.is_integer()

def width():
    """@contract
    ensure result == 6
    """
    return len("a😀".encode("utf-16-le"))

def dump():
    """@contract
    ensure result == '{"b": 2, "a": "\\\\u00e9"}'
    """
    return json.dumps({'b':2,'a':'é'})

def encoding_exception():
    """@contract
    ensure result == 7
    """
    try:
        return len("\\ud800".encode("utf-8"))
    except ValueError:
        return 7
`;
function ops(expr) {
  return [expr.op, ...expr.args.flatMap(ops)];
}
test('both frontends lower logical selection, integers, serialization and encoding to the same operations', () => {
  const sources = new Map([
    ['common.ts', ts],
    ['common.py', py],
  ]);
  for (const ir of extract([...sources.keys()], sources)) {
    for (const [name, op] of Object.entries({
      choose: 'or',
      integral: 'isInteger',
      width: 'encodeText',
      dump: 'jsonStringify',
    })) {
      const fn = ir.functions.find((f) => f.name === name);
      assert.ok(ops(fn.body.at(-1).expr).includes(op), fn.symbol + ' ' + op);
      if (name === 'choose') assert.ok(ops(fn.clauses[0].expr).includes(op));
    }
  }
});
for (const [file, source] of [
  ['common.ts', ts],
  ['common.py', py],
]) {
  test(file + ' shared operations retain runtime values and exceptions', async () => {
    const rows = await analyze(source, file);
    for (const name of ['choose', 'width', 'dump']) proved(rows(name));
    if (file.endsWith('.py')) proved(rows('encoding_exception'));
    assert.ok(
      rows('integral').some((r) => r.policy_result === 'violated' && r.counterexample?.result === false),
    );
    const broken = await analyze(
      source
        .replace('return text || "empty"', 'return text')
        .replace('return text or "empty"', 'return text'),
      file,
    );
    assert.equal(
      broken('choose').find((r) => r.policy_result === 'violated')?.counterexample?.inputs.text,
      '',
    );
  });
}
test('the IR language determines truth even without a source file extension', () => {
  const loc = { file: 'virtual-source', line: 1, column: 1, endLine: 1, endColumn: 2 };
  const expr = { op: 'truth', args: [{ op: 'sequence', args: [], loc }], loc };
  for (const language of ['python', 'typescript'])
    assert.equal(evalExpr(expr, new Map(), new Map(), { language }).term, String(language === 'typescript'));
});

test('local arrows and lambdas read their captures at the time of the call', async () => {
  const programs = [
    [
      'scope.ts',
      `/** @contract
 * ensure result === x + "!"
 */
function captured(x:string) {
  let suffix = "?";
  const add = (text:string) => text + suffix;
  suffix = "!";
  return [x].map(add)[0];
}
/** @contract
 * ensure result === "innerouter"
 */
function shadow() {const x = "outer"; const f = (x:string) => x; return f("inner") + x;}
`,
    ],
    [
      'scope.py',
      `def captured(x:str):
    """@contract
    ensure result == x + "!"
    """
    suffix = "?"
    add = lambda text: text + suffix
    suffix = "!"
    return list(map(add, [x]))[0]

def shadow():
    """@contract
    ensure result == "innerouter"
    """
    x = "outer"
    f = lambda x: x
    return f("inner") + x
`,
    ],
  ];
  for (const [file, source] of programs) {
    const rows = await analyze(source, file);
    proved(rows('captured'));
    proved(rows('shadow'));
    const broken = await analyze(source.replace('suffix = "!"', 'suffix = "?"'), file);
    const witness = broken('captured').find((r) => r.counterexample)?.counterexample;
    assert.ok(witness);
    assert.equal(witness.result, witness.inputs.x + '?');
  }
});

test('exception messages evaluate their operands before raising the requested class', async () => {
  const examples = [
    ['throw.ts', `/** @contract
 * ensure result === true
 */
function caught(n:number) {
  try { throw new Error(\`bad \${n}\`); } catch { return true; }
}
/** @contract
 * ensure result === true
 */
function quotient(n:bigint) {
  try { throw new Error(\`bad \${1n/n}\`); } catch { return true; }
}`],
    ['throw.py', `def caught(n:float):
    """@contract
    ensure result == True
    """
    try:
        raise ValueError(f'bad {n}')
    except ValueError:
        return True

def quotient(n:int):
    """@contract
    ensure result == (n != 0)
    """
    try:
        raise ValueError(f'bad {1//n}')
    except ZeroDivisionError:
        return False
    except ValueError:
        return True
`],
  ];
  for (const [file, source] of examples) {
    const rows = await analyze(source, file);
    proved(rows('caught'));
    if (file.endsWith('.py')) {
      const results = rows('quotient');
      assert.ok(results.some(r => r.policy_result === 'satisfied' && r.applicability === 'normal return on legal inputs'));
      assert.ok(results.every(r => r.policy_result === 'satisfied' || r.coverage_gaps.some(g => g.includes('digit limit'))));
    } else proved(rows('quotient'));
  }
});

test('an optional object field has the same guard in the body and the contract', async () => {
  const programs = [
    ['maybe.ts', `type Entry = { value?: {text:string} };
/** @contract
 * ensure result === (entry.value?.text ?? 'missing')
 */
function label(entry:Entry) { return entry.value?.text ?? 'missing'; }`],
    ['maybe.py', `from dataclasses import dataclass
@dataclass(frozen=True)
class Text:
    text: str
@dataclass(frozen=True)
class Entry:
    value: Text | None
def label(entry:Entry):
    """@contract
    ensure result == (entry.value.text if entry.value is not None else 'missing')
    """
    return entry.value.text if entry.value is not None else 'missing'
`],
  ];
  for (const [file, source] of programs) {
    const rows = await analyze(source, file);
    proved(rows('label'));
    const broken = await analyze(source.replace(/return (entry\.value[^\n]*?)'missing'/, "return $1''"), file);
    assert.ok(broken('label').some(r => r.counterexample?.result === ''));
  }
});

test('module tables use literal keys and retain changes visible outside a function', async () => {
  const ts = `const levels = { low:0n, high:2n };
/** @contract
 * ensure result === (k === 'low' ? 0n : 2n)
 */
export function grade(k:'low'|'high') { return levels[k]; }`;
  const py = `from typing import Literal
levels = {'low':0, 'high':2}
def grade(k:Literal['low','high']):
    """@contract
    ensure result == (0 if k == 'low' else 2)
    """
    return levels[k]
`;
  for (const [file, source, open] of [
    ['table.ts', ts, false],
    ['exported.ts', 'export '+ts, true],
    ['table.py', py, true],
  ]) {
    const results = (await analyze(source, file))('grade');
    if (open) {
      assert.ok(results.some(r => r.policy_result === 'satisfied' && r.applicability === 'normal return on legal inputs'), JSON.stringify(results.map(r=>r.coverage_gaps)));
      assert.ok(results.some(r => r.coverage_gaps.some(g => g.includes('Module table may have changed'))));
      assert.ok(results.every(r => ['unknown','satisfied'].includes(r.policy_result)));
    } else proved(results);
    const mutated = source.replace('low:0n','low:1n').replace("'low':0","'low':1");
    const witness = (await analyze(mutated, file))('grade').find(r => r.counterexample)?.counterexample;
    assert.equal(witness?.inputs.k, 'low');
    if (open) assert.ok(witness.environment['module ' + file + '::levels matches initializer']);
  }
  const changed = ts.replace('/**', 'levels.low = 2n;\n/**');
  assert.ok((await analyze(changed, 'changed.ts'))('grade').every(r => r.policy_result === 'unknown'));
});
