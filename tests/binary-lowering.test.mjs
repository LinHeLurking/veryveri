import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { extract } from '../dist/frontends/index.js';
const src = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const tsFile = 'src/frontends/typescript.ts',
  pyFile = 'src/frontends/python.py';
const originals = new Map([tsFile, pyFile].map(file => [file, src(file)]));
const probeSources = {
  'subtract.py': `def subtract(left:int,right:int):
    """
    @contract
    ensure result + right == left
    """
    return left - right
`,
  'subtract.ts': `/** @contract
 * ensure result + right === left
 */
function subtract(left: bigint,right: bigint) {return left - right;}
`,
};
const probes = new Map(Object.entries(probeSources));
const golden = extract([...probes.keys()], probes);
async function replayAdapter(file, adapter, program, programFile) {
  if (file === pyFile) {
    return JSON.parse(
      execFileSync(
        'python3',
        [
          '-I',
          '-c',
          `
import json,sys
payload=json.load(sys.stdin)
code={'__name__':'adapter_under_test'}
exec(compile(payload['adapter'],'python.py','exec'),code)
print(json.dumps(code['extract']({payload['file']:payload['program']})))
`,
        ],
        {
          encoding: 'utf8',
          maxBuffer: 4096 * 1024,
          input: JSON.stringify({ adapter, program, file: programFile }),
        },
      ),
    )[0];
  }
  const compiled = ts.transpileModule(adapter, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const linked = compiled.replace(/from (['"])([^'"]+)\1/g, (_match, _quote, specifier) => {
    const target = specifier.startsWith('.')
      ? new URL(specifier, new URL('../dist/frontends/typescript.js', import.meta.url)).href
      : import.meta.resolve(specifier);
    return 'from ' + JSON.stringify(target);
  });
  const mod = await import('data:text/javascript;base64,' + Buffer.from(linked).toString('base64'));
  return mod.extractTypeScript(new Map([[programFile, program]]))[0];
}
function mutant(source, py, change) {
  if (change === 'dispatch') {
    const before = py
      ? "if isinstance(token, ast.Sub):\n        return '-'"
      : "if (token.kind === ts.SyntaxKind.MinusToken) return '-'";
    assert.equal(source.split(before).length, 2);
    return source.replace(before, before.replace("return '-'", "return '+'"));
  }
  const before = py
    ? "return {'op': op, 'args': [left, right], 'loc': loc}"
    : 'return { op, args: [left, right], loc };';
  const after =
    change === 'swap'
      ? before.replace('left, right', 'right, left')
      : py
        ? before.replace("'op': op", "'op': '+'")
        : before.replace('{ op,', "{ op: '+',");
  assert.equal(source.split(before).length, 2);
  return source.replace(before, after);
}

for (const py of [false, true])
  test(
    (py ? 'Python' : 'TypeScript') +
      ' production binary lowering retains both operand subtrees and subtraction semantics',
    async (t) => {
      const file = py ? pyFile : tsFile,
        userfile = py ? 'subtract.py' : 'subtract.ts';
      const original = originals.get(file);
      const specification = golden.find((ir) => ir.file === userfile).functions[0].clauses;
      const ensure = specification.find((c) => c.kind === 'ensure').expr;
      assert.equal(ensure.op, '==');
      assert.equal(ensure.args[0].op, '+');
      assert.deepEqual(
        ensure.args[0].args.map((e) => e.value),
        ['result', 'right'],
      );
      assert.equal(ensure.args[1].value, 'left');
      for (const change of ['original', 'swap', 'add', 'dispatch'])
        await t.test(change, async () => {
          const adapter = change === 'original' ? original : mutant(original, py, change);
          const lowered = await replayAdapter(file, adapter, probes.get(userfile), userfile);
          const expr = lowered.functions.find(fn => fn.name === 'subtract').body[0].expr;
          assert.equal(expr.op, change === 'original' || change === 'swap' ? '-' : '+');
          assert.deepEqual(expr.args.map(arg => arg.value), change === 'swap' ? ['right', 'left'] : ['left', 'right']);
        });
    },
  );

for (const py of [false, true])
  test(
    (py ? 'Python' : 'TypeScript') + ' conditional lowering preserves child order and lazy division',
    async (t) => {
      const file = py ? pyFile : tsFile;
      const programFile = py ? 'choose.py' : 'choose.ts';
      const program = py
        ? `def choose(n:int):
    """
    @contract
    ensure n != 0 or result == 7
    ensure n == 0 or result == 42 // n
    ensure n != 1 or result == 42
    """
    return 7 if n == 0 else 42 // n
`
        : `/** @contract
 * ensure n !== 0n || result === 7n
 * ensure n === 0n || result === 42n / n
 * ensure n !== 1n || result === 42n
 */
function choose(n:bigint) {return n === 0n ? 7n : 42n / n;}
`;
      const before = py
        ? 'return (node.test, node.body, node.orelse)'
        : 'return [node.condition, node.whenTrue, node.whenFalse]';
      const after = py
        ? 'return (node.test, node.orelse, node.body)'
        : 'return [node.condition, node.whenFalse, node.whenTrue]';
      for (const swap of [false, true])
        await t.test(swap ? 'swapped branches' : 'original', async () => {
          const original = originals.get(file);
          assert.equal(original.split(before).length, 2);
          const adapter = swap ? original.replace(before, after) : original;
          const lowered = await replayAdapter(file, adapter, program, programFile);
          const expr = lowered.functions[0].body[0].expr;
          assert.equal(expr.args[0].op, '==');
          const [whenZero, otherwise] = swap ? [expr.args[2], expr.args[1]] : expr.args.slice(1);
          assert.equal(Number(whenZero.value), 7);
          assert.equal(otherwise.op, py ? '//' : 'truncdiv');
          assert.equal(Number(otherwise.args[0].value), 42);
          assert.equal(otherwise.args[1].value, 'n');
        });
    },
  );
