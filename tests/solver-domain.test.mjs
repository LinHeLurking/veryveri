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
