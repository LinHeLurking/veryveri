import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { defaults } from '../dist/config.js';
import { finalizeEvidence } from '../dist/evidence/index.js';
import { extract } from '../dist/frontends/index.js';
import { analyzeFunctions } from '../dist/function/index.js';

const src = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const tsFile = 'src/frontends/typescript.ts',
  pyFile = 'src/frontends/python.py';
const originals = new Map(['src/ir.ts', tsFile, pyFile].map((file) => [file, src(file)]));
const names = new Set(['binaryNode', 'binary_node', 'additiveOperator', 'additive_operator']);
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
const config = { ...defaults };
async function check(irs, sources) {
  return finalizeEvidence(
    await analyzeFunctions(irs, { sources, config, artifact: (n) => n }),
    config,
  ).filter((row) => row.judgment === 'normal_postcondition');
}
function prove(rows) {
  assert.ok(
    rows.length &&
      rows.every((r) => r.policy_result === 'satisfied' && r.own_level === 'proved' && r.completion),
    JSON.stringify(rows.map((r) => [r.predicate, r.policy_result, r.coverage_gaps])),
  );
}
async function replayAdapter(file, adapter, program) {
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
print(json.dumps(code['extract']({'subtract.py':payload['program']})))
`,
        ],
        { encoding: 'utf8', maxBuffer: 4096 * 1024, input: JSON.stringify({ adapter, program }) },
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
  return mod.extractTypeScript(new Map([['subtract.ts', program]]))[0];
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
          const sources = new Map(originals).set(file, adapter);
          const units = extract([...sources.keys()], sources)
            .filter((ir) => ir.file === file)
            .map((ir) => ({ ...ir, functions: ir.functions.filter((f) => names.has(f.name)) }));
          const constructor = await check(units, sources);
          if (change === 'original') {
            assert.equal(new Set(constructor.map((r) => r.predicate)).size, py ? 7 : 8);
            prove(constructor);
          } else {
            const failing = constructor.filter((row) => row.policy_result !== 'satisfied');
            assert.ok(failing.length);
            if (!py || change !== 'swap')
              assert.ok(failing.some((row) => row.policy_result === 'violated' && row.counterexample));
          }
          const lowered = await replayAdapter(file, adapter, probes.get(userfile));
          // Mutating an adapter can corrupt a user's contract too. Check its body
          // against an independently retained, explicitly inspected specification.
          const subject = lowered.functions.find((f) => f.name === 'subtract');
          const rows = await check(
            [{ ...lowered, functions: [{ ...subject, clauses: specification }] }],
            probes,
          );
          if (change === 'original') return prove(rows);
          const witness = rows.find((r) => r.policy_result === 'violated')?.counterexample;
          assert.ok(witness, JSON.stringify(rows.map((r) => [r.policy_result, r.coverage_gaps])));
          const left = BigInt(witness.inputs.left),
            right = BigInt(witness.inputs.right);
          assert.equal(BigInt(witness.result), change === 'swap' ? right - left : left + right);
          assert.notEqual(BigInt(witness.result), left - right);
        });
    },
  );

test('operand identity respects shallow copies and shared children', async () => {
  const tsSource = `/** @contract
 * ensure result === true
 */
function copied() {
  const child={op:'int'};
  const left={child};
  const copied={...left};
  return copied !== left && copied.child === left.child;
}
`;
  const pySource = `def copied():
    """
    @contract
    ensure result == True
    """
    child={'op':'int'}
    left={'child':child}
    copied=dict(left)
    return copied is not left and copied['child'] is left['child']
`;
  const sources = new Map([
    ['copies.ts', tsSource],
    ['copies.py', pySource],
  ]);
  prove(await check(extract([...sources.keys()], sources), sources));
});
