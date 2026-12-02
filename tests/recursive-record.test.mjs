import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { extract } from '../dist/frontends/index.js';
import { integer } from '../dist/function/scalars.js';
import { readSequence } from '../dist/function/sequences.js';
import { Terms } from '../dist/function/values.js';
import { analyze } from './helpers/analysis.mjs';

const programs = {
  ts: `
interface Root {tag: string; children: BranchAlias[]}
interface Branch {tag: string; parents: Root[]}
type BranchAlias = Branch;
/** @contract
 * ensure result === root.children[0].parents[0].tag
 */
function label(root: Root): string {
  const branch = root.children[0];
  const parent = branch.parents[0];
  return parent.tag;
}
/** @contract
 * ensure result === 'changed'
 */
function changeRoot(root: Root): string {
  const branch = root.children[0];
  const parent = branch.parents[0];
  root.tag = 'changed';
  return parent.tag;
}
function walk(root: Root): string {
  if (root.children.length === 0) return root.tag;
  return walk(root.children[0].parents[0]);
}`,
  py: `
from dataclasses import dataclass
@dataclass
class Root:
    tag: str
    children: list['BranchAlias']
@dataclass
class Branch:
    tag: str
    parents: list[Root]
BranchAlias = Branch
def label(root: Root) -> str:
    """@contract
    ensure result == root.children[0].parents[0].tag
    """
    branch = root.children[0]
    parent = branch.parents[0]
    return parent.tag
def changeRoot(root: Root) -> str:
    """@contract
    ensure result == 'changed'
    """
    branch = root.children[0]
    parent = branch.parents[0]
    root.tag = 'changed'
    return parent.tag
def walk(root: Root) -> str:
    if len(root.children) == 0:
        return root.tag
    return walk(root.children[0].parents[0])`,
};

for (const [language, program] of Object.entries(programs)) {
  test('mutually recursive field reads, aliases and a replayable wrong field in ' + language, async () => {
    const file = 'tree.' + language;
    const ir = extract([file], new Map([[file, program]]))[0];
    const label = ir.functions.find((f) => f.name === 'label');
    const root = label.params[0].type;
    const branch = root.fields.children.items[0];
    assert.equal(typeof root.recordName, 'string');
    assert.equal(branch.kind, 'Record');
    assert.deepEqual(branch.fields.parents.items, [{kind:'RecordRef',name:root.recordName}]);
    const children = new Terms(label).initial.get('root').fields.children;
    assert.equal(children.sequenceLookup.slots.length, 0);
    readSequence(children, integer('2'), language === 'py');
    assert.deepEqual(children.sequenceLookup.slots.map(s => s.position), ['2']);
    assert.equal(children.sequenceLookup.slots[0].value.fields.parents.sequenceLookup.slots.length, 0);
    const rows = await analyze(program, file);
    assert.ok(rows('label').some(r => r.completion && r.policy_result === 'satisfied' && r.own_level === 'proved'));
    assert.ok(rows('label').some(r => r.coverage_gaps.some(g => /custom record layout/.test(g))));
    assert.ok(rows('changeRoot').some(r => r.coverage_gaps.some(g => /recursive input record needs a heap alias model/.test(g))));
    const walk = rows('walk', 'coverage');
    assert.ok(walk.some(r => r.coverage_gaps.some(g => /structural termination argument/.test(g))));
    assert.ok(walk.every(r => !r.coverage_gaps.some(g => /depth exhausted/.test(g))));

    const mutant = program.replace('return parent.tag', 'return branch.tag');
    const failed = (await analyze(mutant, file))('label').find(r => r.policy_result === 'violated');
    assert.ok(failed?.counterexample);
    const { inputs, result } = failed.counterexample;
    const branchInput = inputs.root.children[0];
    assert.equal(result, branchInput.tag);
    assert.notEqual(result, branchInput.parents[0].tag);
    if (language === 'ts') {
      const script = ts.transpileModule(mutant, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
      assert.equal(vm.runInNewContext(script + '\nlabel(input)', { input: inputs.root }), result);
    } else {
      const replay = [
        'import json, sys',
        'def build_root(r): return Root(r["tag"], [build_branch(b) for b in r["children"]])',
        'def build_branch(b): return Branch(b["tag"], [build_root(r) for r in b["parents"]])',
        'print(json.dumps(label(build_root(json.load(sys.stdin)))))',
      ].join('\n');
      const output = execFileSync('python3', ['-c', mutant + '\n' + replay], { input: JSON.stringify(inputs.root) });
      assert.equal(JSON.parse(output), result);
    }
  });
}
