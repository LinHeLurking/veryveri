import assert from 'node:assert/strict';
import test from 'node:test';
import { Solver } from '../dist/function/solver.js';

test('satisfiability reflects omitted input domains even when no model was requested', async () => {
  const artifacts = new Map();
  const ctx = {config:{timeoutMs:2000},artifact:(name,text)=>{
    const id = artifacts.size+'/'+name;
    artifacts.set(id,text);
    return id;
  }};
  const loc = { file:'domain.ts', line:1, column:1, endLine:1, endColumn:2 };
  const solver = new Solver(ctx, {name:'domain'});
  const variables = new Map([['v0_result','Int'],['v1_input','Int']]);
  const ok = ['(>= v1_input 0)'];
  const impossible = [...ok,'(< v1_input 0)'];
  const conditions = ['(= v0_result 1)'];
  for (const internal of [true,false]) {
    for (const observed of [{}, {result:'v0_result'}]) {
      const positive = await solver.check(variables,conditions,observed,loc,ok,internal);
      assert.equal(positive.status,'sat');
      const negative = await solver.check(variables,conditions,observed,loc,impossible,internal);
      assert.equal(negative.status,'unsat');
      assert.match(artifacts.get(negative.artifact), /\(assert \(< v1_input 0\)\)/);
      const restored = await solver.check(variables,conditions,observed,loc,ok,internal);
      assert.equal(restored.status,'sat');
    }
  }
});

test('independent domains issue replayable certificates and keep observed models joint', async () => {
  const files = new Map();
  const solver = new Solver(
    {
      config: { timeoutMs: 3000 },
      artifact: (name, text) => {
        const ref = files.size + '/' + name;
        files.set(ref, text);
        return ref;
      },
    },
    { name: 'parts' },
  );
  const loc = { file: 'domain.ts', line: 1, column: 1, endLine: 1, endColumn: 2 };
  const variables = new Map([
    ['tag', 'String'],
    ...Array.from({ length: 60 }, (_, i) => ['length' + i, 'Int']),
  ]);
  const domain = Array.from({ length: 60 }, (_, i) => '(<= 0 length' + i + ')');
  const conditions = ['(= tag "length0 ""tag""")'];
  const sat = await solver.check(variables, conditions, {}, loc, domain);
  assert.equal(sat.status, 'sat');
  const proof = JSON.parse(files.get(sat.resultArtifact));
  assert.equal(proof.stage, 'independent-checks');
  assert.equal(proof.components.length, 2);
  assert.ok(proof.components.every((c) => files.has(c.result_artifact) && files.has(c.query_artifact)));
  assert.ok(proof.components.some((c) => c.bindings.length === 60));
  assert.match(files.get(sat.artifact), /\(assert \(<= 0 length59\)\)/);
  assert.ok(!Object.keys(sat.values).length);
  const model = await solver.check(variables, conditions, { answer: 'tag' }, loc, domain);
  assert.equal(model.values.answer, 'length0 "tag"');
  assert.equal(JSON.parse(files.get(model.resultArtifact)).stage, 'model');
  for (const extra of ['false', '(< length59 0)']) {
    for (const internal of [true, false]) {
      const impossible = await solver.check(variables, conditions, {}, loc, [...domain, extra], internal);
      assert.equal(impossible.status, 'unsat');
      assert.ok(files.get(impossible.artifact).includes('(assert ' + extra + ')'));
    }
  }
});

test('two underspecified divisions that share their value stay in one SMT query', async () => {
  const files = new Map();
  const solver = new Solver(
    {
      config: { timeoutMs: 3000 },
      artifact: (name, text) => {
        const ref = files.size + '/' + name;
        files.set(ref, text);
        return ref;
      },
    },
    { name: 'division' },
  );
  const loc = { file: 'domain.ts', line: 1, column: 1, endLine: 1, endColumn: 2 };
  const result = await solver.check(
    new Map([
      ['a', 'Int'],
      ['b', 'Int'],
    ]),
    ['(= (div a 0) 3)', '(= (div b 0) 4)'],
    {},
    loc,
    ['(= a 7)', '(= b 7)', 'true', 'true'],
  );
  assert.equal(result.status, 'unsat');
  assert.equal(JSON.parse(files.get(result.resultArtifact)).stage, 'check');
});

test('independent path guards in both languages retain the complete mutant input', async () => {
  const {analyze,proved}=await import('./helpers/analysis.mjs');
  const ts=`/** @contract
 * ensure result !== 2
 */
function choose(a:boolean,b:boolean,c:boolean,d:boolean,e:boolean,f:boolean) {
 if (!a) return 0;
 if (!b) return 0;
 if (!c) return 0;
 if (!d) return 0;
 if (!e) return 0;
 if (!f) return 0;
 return 1;
}`;
  const py=`def choose(a:bool,b:bool,c:bool,d:bool,e:bool,f:bool):
    """
    @contract
    ensure result != 2
    """
    if not a: return 0
    if not b: return 0
    if not c: return 0
    if not d: return 0
    if not e: return 0
    if not f: return 0
    return 1`;
  for(const [ext,source] of [['ts',ts],['py',py]]) {
    const run=async s=>(await analyze(s,'parts.'+ext))('choose');
    proved(await run(source));
    const witness=(await run(source.replace('return 1','return 2'))).find(row=>row.counterexample)?.counterexample;
    assert.deepEqual(witness.inputs,{a:true,b:true,c:true,d:true,e:true,f:true});
    assert.equal(witness.result,2);
  }
});
