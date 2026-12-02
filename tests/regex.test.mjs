import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, proved } from './helpers/analysis.mjs';

test('the regex models preserve Unicode differences, missing captures and native replacement syntax', async () => {
  const ts = await analyze(String.raw`
/** @contract
 * ensure result === false
 */
function digit() { return /^\d+$/.test('١'); }
/** @contract
 * ensure result === undefined
 */
function absent() { return /^(a)?b$/.exec('b')?.[1]; }
/** @contract
 * ensure result === 'ba'
 */
function substitute() { return 'ab'.replace(/(a)(b)/,'$2$1'); }
/** @contract
 * ensure result === 0
 */
function cut() { return [1,2].slice(null,null).length; }`);
  const py = await analyze(
    String.raw`import re
def digit():
    """@contract
    ensure result == True
    """
    return bool(re.fullmatch(r'\d+', '١'))
def absent():
    """@contract
    ensure result is None
    """
    return re.fullmatch('(a)?b','b')[1]
def substitute():
    """@contract
    ensure result == 'ba'
    """
    return re.sub('(a)(b)',r'\2\1','ab')
def cut():
    """@contract
    ensure result == '🦊'
    """
    return 'a🦊b'[-2:-1]
`,
    'case.py',
  );
  for (const name of ['digit', 'absent', 'substitute', 'cut']) {
    proved(ts(name));
    proved(py(name));
  }
});

test('unmodeled regex patterns, symbolic operands and replacement callbacks retain a gap', async () => {
  const ts = await analyze(String.raw`
/** @contract
 * ensure result === true
 */
function symbolic(text:string) { return /x/.test(text); }
/** @contract
 * ensure result === false
 */
function nested() { return /(a+)+b/.test('aaaaaaaaaa'); }
/** @contract
 * ensure result === 'A'
 */
function custom(parseInt:(s:string,base:number)=>number) {
  return '41'.replace(/([0-9a-f]+)/,(_,code)=>String.fromCodePoint(parseInt(code,16)));
}`);
  const py = await analyze(
    `import re
def symbolic(text: str):
    """@contract
    ensure result == True
    """
    return bool(re.search('x',text))
def nested():
    """@contract
    ensure result == False
    """
    return bool(re.search('(a+)+b','aaaaaaaaaa'))
def custom(re):
    """@contract
    ensure result == True
    """
    return bool(re.search('x','x'))
`,
    'case.py',
  );
  for (const rows of [ts, py]) {
    assert.ok(
      rows('symbolic').some((r) =>
        r.coverage_gaps.includes('Regular expression needs concrete string operands'),
      ),
    );
    assert.ok(
      rows('nested').some((r) =>
        r.coverage_gaps.includes('Regular expression exceeds the bounded pattern or input model'),
      ),
    );
    assert.ok(rows('custom').some((r) => r.policy_result === 'unknown'));
  }
});

test('source filename filters cover arbitrary prefixes and preserve final-newline semantics', async () => {
  const suffixes = ['.py', '.ts', '.mts', '.cts', '.tsx'];
  const pattern = String.raw`\.(?:py|(?:m|c)?ts|tsx)$`;
  const tsEnds = suffixes.map(s => `name.endsWith('${s}')`).join(' || ');
  const pyEnds = suffixes.flatMap(s => [s, s+'\n']).map(s => `name.endswith(${JSON.stringify(s)})`).join(' or ');
  const ts = `/** @contract
 * ensure result === ((${tsEnds}) && !name.endsWith('.d.ts'))
 */
function isSource(name:string) { return /${pattern}/.test(name) && !name.endsWith('.d.ts'); }`;
  const py = `import re
def isSource(name:str):
    """@contract
    ensure result == ((${pyEnds}) and not name.endswith('.d.ts'))
    """
    return bool(re.search(r'${pattern}',name)) and not name.endswith('.d.ts')
`;
  for (const [file, source] of [['names.ts', ts], ['names.py', py]]) {
    proved((await analyze(source, file))('isSource'));
    const incorrect = source.replace(pattern, pattern.replace('m|c', 'c'));
    const rows = (await analyze(incorrect, file))('isSource');
    const witness = rows.find(r => r.counterexample)?.counterexample;
    assert.match(witness?.inputs.name, /\.mts\n?$/);
    assert.equal(witness.result, false);
  }
});
