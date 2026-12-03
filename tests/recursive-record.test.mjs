import assert from 'node:assert/strict';
import test from 'node:test';
import { extract } from '../dist/frontends/index.js';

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
  test('recursive field types retain their original record reference in ' + language, () => {
    const file = 'tree.' + language;
    const ir = extract([file], new Map([[file, program]]))[0];
    const label = ir.functions.find((f) => f.name === 'label');
    const root = label.params[0].type;
    const branch = root.fields.children.items[0];
    assert.equal(typeof root.recordName, 'string');
    assert.equal(branch.kind, 'Record');
    assert.deepEqual(branch.fields.parents.items, [{kind:'RecordRef',name:root.recordName}]);
  });
}
