import assert from 'node:assert/strict';
import test from 'node:test';
import { extract } from '../dist/frontends/index.js';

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
