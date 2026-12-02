import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import tsCompiler from 'typescript';
import { analyze, proved } from './helpers/analysis.mjs';

function replay(file, source, invocation) {
  if (file.endsWith('.py')) return JSON.parse(execFileSync('python3',['-I','-'], {
    input: source + '\nimport json\nprint(json.dumps(' + invocation + '))', encoding: 'utf8',
  }));
  const js = tsCompiler.transpileModule(source, {compilerOptions: {target:tsCompiler.ScriptTarget.ES2022}}).outputText;
  return vm.runInNewContext(js + '\n' + invocation);
}

test('graph.evaluate dispatches once and preserves default, fallthrough, and break (f2ac19b)', async () => {
  const ts = `/** @contract
 * ensure result === (e.op === 'var' ? 'vf' : e.op === 'field' ? 'f' : e.op === 'neg' ? 'n' : 'df')
 */
function evaluate(e:{op:string}) {
  let s = '';
  switch (e.op) {
    case 'neg': return 'n';
    case 'var': s = 'v'; break;
    default: s = 'd';
    case 'field': return s + 'f';
  }
  return s + 'f';
}`;
  const py = `from dataclasses import dataclass
@dataclass
class Expr:
    op:str
def evaluate(e:Expr):
    """@contract
    ensure result == ('vf' if e.op == 'var' else 'f' if e.op == 'field' else 'n' if e.op == 'neg' else 'df')
    """
    match e.op:
        case 'neg': return 'n'
        case 'var': return 'vf'
        case 'field': return 'f'
        case _: return 'df'
`;
  for (const [file, source, before, after] of [
    ['dispatch.ts',ts,"s = 'v'; break", "s = '?'; break"],
    ['dispatch.py',py,"case 'var': return 'vf'", "case 'var': return '?f'"],
  ]) {
    proved((await analyze(source,file))('evaluate'));
    const broken = (await analyze(source.replace(before,after),file))('evaluate');
    const witness = broken.find(row => row.counterexample)?.counterexample;
    assert.equal(witness?.inputs.e.op, 'var');
    assert.equal(witness.result, '?f');
    const invoke = file.endsWith('.py') ? 'evaluate(Expr("var"))' : 'evaluate({op:"var"})';
    assert.equal(replay(file,source,invoke), 'vf');
    assert.equal(replay(file,source.replace(before,after),invoke), witness.result);
  }
});

test('tlc.predicate checks labels and guards in order and skips later failing expressions (dcd27f3)', async () => {
  const ts = `/** @contract
 * ensure result === (n === 0n ? 'hit' : 'raised')
 */
function predicate(n:bigint) {
  try {
    switch (n) {
      case 0n: return 'hit';
      case 1n / 0n: return 'late';
      default: return 'missing';
    }
  } catch { return 'raised'; }
}`;
  const py = `def predicate(n:int):
    """@contract
    ensure result == ('hit' if n == 0 else 'raised')
    """
    try:
        match n:
            case 0: return 'hit'
            case _ if 1 // 0: return 'late'
            case _: return 'missing'
    except ZeroDivisionError:
        return 'raised'
`;
  for (const [file,source] of [['guards.ts',ts],['guards.py',py]]) {
    const rows = (await analyze(source,file))('predicate');
    proved(rows);
    const broken = (await analyze(source.replace("return 'raised'", "return 'other'"),file))('predicate');
    const witness = broken.find(r => r.counterexample)?.counterexample;
    assert.ok(witness);
    assert.notEqual(BigInt(witness.inputs.n), 0n);
    assert.equal(witness.result, 'other');
    const invoke = 'predicate(' + BigInt(witness.inputs.n).toString() + (file.endsWith('.py') ? ')' : 'n)');
    assert.equal(replay(file,source,invoke), 'raised');
    assert.equal(replay(file,source.replace("return 'raised'", "return 'other'"),invoke), witness.result);
  }
});

test('Python singleton patterns compare identity and alternatives respect their guard', async () => {
  const source = `def flag(use_number:bool):
    """@contract
    ensure result == (5 if use_number else 7)
    """
    x = 1 if use_number else True
    match x:
        case True: return 7
        case 1 | 2 if x > 0: return 5
        case _: return 0
`;
  proved((await analyze(source,'flags.py'))('flag'));
});
