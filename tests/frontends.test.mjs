import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { extract } from '../dist/frontends/index.js';

function parse(sources) {
  return extract(Object.keys(sources), new Map(Object.entries(sources)));
}
function at(source, loc) {
  const lines = source.split(/\r?\n/).slice(loc.line - 1, loc.endLine);
  lines[lines.length - 1] = lines.at(-1).slice(0, loc.endColumn - 1);
  lines[0] = lines[0].slice(loc.column - 1);
  return lines.join('\n');
}

const python = `from dataclasses import dataclass, replace
from typing import Literal
@dataclass(frozen=True)
class Account:
    balance: int
    status: Literal['open','closed']

def withdraw(account: Account, amount: int) -> Account:
    """@contract
    verify: bounded_proved
    bounds: amount=0..100
    require 0 <= amount <= account.balance else reject
    ensure result.balance == old(account.balance) - amount
    """
    return replace(account, balance=account.balance - amount)
`;
const typescript = `type Account = Readonly<{balance: bigint; status: 'open' | 'closed'}>;
/** @contract
 * verify: bounded_proved
 * bounds: amount=0..100
 * require 0n <= amount && amount <= account.balance else reject
 * ensure result.balance === old(account.balance) - amount
 */
export function withdraw(account: Account, amount: bigint): Account {
    return {...account, balance:account.balance - amount};
}`;

test('independent host ASTs lower typed withdrawal contracts and immutable updates', () => {
  const sources = { 'virtual/account.py': python, 'virtual/account.ts': typescript };
  for (const ir of parse(sources)) {
    assert.deepEqual(ir.diagnostics, []);
    const [fn] = ir.functions;
    assert.equal(fn.symbol, `${ir.file}::withdraw`);
    const type = fn.params[0].type;
    assert.equal(type.mutable, false);
    assert.equal(type.fields.balance.kind, 'Int');
    assert.deepEqual([...type.fields.status.values].sort(), ['closed', 'open']);
    assert.equal(fn.intent, 'bounded_proved');
    assert.deepEqual(fn.bounds.amount, [0, 100]);
    const [pre, post] = fn.clauses;
    assert.equal(pre.reject, true);
    if (ir.file.endsWith('.py')) {
      assert.equal(pre.expr.op, 'compareChain');
      assert.deepEqual(pre.expr.operators, ['<=', '<=']);
      assert.deepEqual(pre.expr.args.map(arg => at(sources[ir.file], arg.loc)), ['0', 'amount', 'account.balance']);
    } else assert.equal(pre.expr.op, 'and');
    assert.equal(post.expr.args[1].args[0].op, 'old');
    assert.equal(at(sources[ir.file], post.loc), post.text);
    assert.equal(at(sources[ir.file], post.expr.args[1].args[0].loc), 'old(account.balance)');
    const update = fn.body[0].expr;
    assert.equal(update.op, 'update');
    if (fn.language === 'typescript') assert.equal(update.value, true, 'spread creates a writable copy');
    assert.equal(update.args[1].value, 'balance');
    assert.equal(update.args[1].args[0].op, '-');
    const version = createHash('sha256').update(sources[ir.file]).digest('hex');
    assert.equal(ir.sourceVersion, version);
    assert.equal(update.args[1].loc.version, version);
  }
});

test('Python preserves refusal, cleanup, caught guards, and reference versus field snapshots', () => {
  const [ir] = parse({
    'refusal.py': `from dataclasses import dataclass
@dataclass
class A:
    balance: int
def debit(a: A, ok: bool) -> int:
    """@contract
    require ok else reject
    ensure a.balance == old(a.balance) on reject
    """
    before = a
    saved = a.balance
    try:
        if not ok:
            a.balance -= 1
            raise ValueError('closed')
        assert a.balance >= 0
    except AssertionError:
        return -1
    else:
        return saved
    finally:
        a.balance = before.balance
`,
  });
  const [fn] = ir.functions;
  assert.equal(fn.params[0].type.mutable, true);
  assert.equal(fn.clauses[1].reject, true);
  assert.equal(fn.body[0].expr.op, 'var');
  assert.equal(fn.body[1].expr.op, 'field');
  const flow = fn.body[2];
  assert.equal(flow.kind, 'try');
  assert.deepEqual(
    flow.body[0].body.map((s) => s.kind),
    ['assign', 'raise'],
  );
  assert.equal(flow.body[0].body[1].reason, 'ValueError');
  assert.equal(flow.body[1].kind, 'assert');
  assert.equal(flow.handlers[0].type, 'AssertionError');
  assert.equal(flow.handlers[0].body[0].expr.op, 'neg');
  assert.equal(flow.otherwise[0].expr.value, 'saved');
  assert.equal(flow.final[0].target, 'a.balance');
});

test('TS checker resolves imported symbols from snapshots and distinguishes callbacks and Float64', () => {
  const [a, b] = parse({
    'virtual/services/a.ts': 'export const quotient = (x: bigint) => x / 2n;',
    'virtual/client/b.ts': `import {quotient as compute} from '../services/a.js';
export function invoke(x: bigint) { return compute(x); }
export function callback(f: typeof compute, x: bigint) { return f(x); }
export function rounded(x: number) { return x / 2; }
export function check(x: bigint) { if (x < 0n) throw new RangeError('bad'); return x; }`,
  });
  assert.equal(a.functions[0].body[0].expr.op, 'truncdiv');
  assert.equal(b.functions[0].body[0].expr.value, a.functions[0].symbol);
  assert.equal(b.functions[1].body[0].expr.value, 'f');
  assert.equal(b.functions[2].params[0].type.kind, 'Float64');
  assert.equal(b.functions[2].body[0].expr.args[1].op, 'float');
  assert.equal(b.functions[3].body[0].body[0].reason, 'RangeError');
});

test('local opaque assumptions bind only one call and include their audited source', () => {
  const sources = {
    'native.py': `def call(x: int) -> int:
    y: int = native(x)  # @verify assume: y >= x; pure; reason: native interface
    return native(y)
`,
    'native.ts': `declare function native(x: bigint): bigint;
export function call(x:bigint) {
  const y = native(x); // @verify assume: y >= x; pure; reason: native interface
  return native(y);
}`,
  };
  for (const ir of parse(sources)) {
    const fn = ir.functions.find((f) => f.name === 'call');
    const local = ir.functions.find((f) => f.unsafe);
    assert.equal(fn.body[0].expr.value, local.symbol);
    assert.equal(fn.body[1].expr.value, 'native');
    assert.equal(local.params[0].name, 'x');
    assert.equal(local.clauses[0].expr.args[0].value, 'result');
    assert.equal(local.clauses[0].expr.args[1].value, 'x');
    assert.equal(local.modifies, 'none');
    assert.equal(local.returns.kind, 'Int');
    assert.equal(local.trustReason, 'native interface');
    assert.match(at(sources[ir.file], local.loc), /^native\(x\).*reason: native interface$/);
  }
});

test('source ranges retain UTF-16 offsets across astral characters and CRLF', () => {
  const [p, t] = parse({
    'unicode.py': `def f(x: int):\r\n    "😀"; return x // 0\r\n`,
    'unicode.ts': `export function f(x: bigint) { "😀"; return x / 0n; }\r\n`,
  });
  assert.equal(p.functions[0].body.at(-1).expr.loc.column, 18);
  assert.equal(t.functions[0].body.at(-1).expr.loc.column, 45);
});

test('module extraction preserves spec line positions and reports top-level effects', () => {
  const sources = {
    'module.py': '"""@module ledger\n\ninit balance = 0\n"""\nstate.balance = 5',
    'module.ts': '/** @module ledger\n *\n * init balance = 0\n */\nstate.balance = 5;',
  };
  for (const ir of parse(sources)) {
    assert.match(ir.moduleSpec.split('\n')[2], /init balance = 0/);
    const gap = ir.diagnostics.find((d) => d.message.includes('module scope'));
    assert.ok(gap);
    assert.equal(gap.loc.line, 5);
  }
});

test('syntax errors produce versioned gaps alongside other valid files', () => {
  const result = parse({
    'bad.ts': 'function broken( {',
    'invalid.py': 'def (',
    'good.py': 'def ok(x: int): return x',
  });
  for (const ir of result.slice(0, 2)) {
    assert.equal(ir.functions.length, 0);
    assert.ok(ir.diagnostics.length > 0);
    assert.equal(ir.diagnostics[0].loc.version, ir.sourceVersion);
  }
  assert.equal(result[2].functions[0].name, 'ok');
});

test('only standard Map constructors lower to collection operations', () => {
  const [ir] = parse({
    'maps.ts': `export {};
    function empty() { const m = new Map<string, bigint>(); return 1n; }
    function iterable(xs: [string, bigint][]) { return new Map(xs); }
    function shadow(Map: new () => object) { return new Map(); }`,
  });
  const [empty, iterable, shadow] = ir.functions;
  assert.equal(empty.body[0].expr.op, 'emptyMap');
  assert.match(empty.assumptions.join(' '), /standard ECMAScript/);
  assert.equal(iterable.body[0].expr.op,'fromIterable');
  assert.equal(shadow.body[0].expr.op,'unsupported');
});

test('both languages lower native predicates and regular expressions to shared IR', () => {
  const files = parse({
    'native.ts': "import ts from 'typescript'; function node(n: ts.Node){ return ts.isIdentifier(n); } function digits(s:string){ return /^\\d+$/.test(s); }",
    'native.py': "import ast,re\ndef node(n:ast.AST): return isinstance(n,ast.Name)\ndef digits(s:str): return re.fullmatch(r'\\d+',s)\ndef tree(): return ast.parse('x=1')",
  });
  for (const file of files) {
    const body = name => file.functions.find(f => f.name === name).body[0].expr;
    assert.equal(body('node').op, 'nodeIs');
    assert.equal(body('digits').op, 'regex');
    assert.equal(body('digits').args[0].op, 'var');
    if (file.file.endsWith('.py')) assert.equal(body('tree').op,'parseAst');
  }
});
