import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';
import { Solver } from '../dist/function/solver.js';
import { literal } from '../dist/function/scalars.js';
import { analyze } from './helpers/analysis.mjs';

const loc = {file:'strings',line:1,column:1,endLine:1,endColumn:2};

test('Z3 string emission and model decoding preserve every UTF-16 unit', async () => {
  const solver = new Solver({config:{timeoutMs:5000},artifact:name=>name},{name:'utf16'});
  const observed = {};
  const expected = {};
  for (let page=0; page<256; page++) {
    const units = Array.from({length:256}, (_,i)=>256*page+i);
    const source = String.fromCharCode(...units);
    // Construct each character independently with Z3's numeric character constructor.
    // A bug shared by our string printer and reader cannot cancel out in this check.
    const reference = '(str.++ '+units.map(n=>'(str.from_code '+n+')').join(' ')+')';
    observed['equal'+page] = '(= '+literal(source).term+' '+reference+')';
    observed['decoded'+page] = reference;
    expected['equal'+page] = true;
    expected['decoded'+page] = source;
  }
  const result = await solver.check(new Map(),[],observed,loc);
  assert.equal(result.status,'sat',result.reason);
  for(const [label,value] of Object.entries(expected)) assert.equal(result.values[label],value,label);
});

test('counterexamples preserve escape-looking text and replay on admitted TS and Python inputs', async () => {
  const inputs = [String.raw`\U0041`,String.raw`\U{FFFF}`,String.raw`\U{FFFFFF}`,
    String.raw`\u0041`,String.raw`\u{1F680}`,'🙂"\\'];
  for (const language of ['ts','py']) {
    const quote = JSON.stringify;
    const source = inputs.map((val,i)=> language==='ts' ?
      `/** @contract\n * require text === ${quote(val)}\n * ensure result !== text\n */\nfunction echo${i}(text:string){return text}` :
      `def echo${i}(text:str):\n    r'''@contract\n    require text == ${quote(val)}\n    ensure result != text\n    '''\n    return text`).join('\n\n');
    const results=await analyze(source,'witness.'+language);
    const witnesses=inputs.map((v,i)=>{
      const witness=results('echo'+i).find(r=>r.policy_result==='violated')?.counterexample;
      assert.equal(witness?.inputs.text,v);
      assert.equal(witness.result,v);
      return witness.inputs.text;
    });
    if(language==='ts'){
      const code=ts.transpile(source);
      const calls=inputs.map((_,i)=>'echo'+i+'(xs['+i+'])');
      assert.deepEqual(JSON.parse(vm.runInNewContext(code+'\nJSON.stringify(['+calls.join(',')+'])',{xs:witnesses})),inputs);
    } else {
      const program=source+'\nimport json,sys\nprint(json.dumps([globals()[f"echo{i}"](s) for i,s in enumerate(json.load(sys.stdin))]))';
      const replay=execFileSync('python3',['-I','-c',program],{input:JSON.stringify(witnesses),encoding:'utf8'});
      assert.deepEqual(JSON.parse(replay),inputs);
    }
  }
});
