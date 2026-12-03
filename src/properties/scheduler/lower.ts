import ts from 'typescript';
import type { Loc } from '../../ir.js';
import { block, location, matches, memberMatches, need, statement } from './syntax.js';

export type Handler = 'run' | 'continuation' | 'request' | 'reply' | 'adopt' | 'release';
export type Opcode = 'submit run' | 'call request' | 'register Promise continuation' | 'publish queue tail' | 'return run Promise' |
  'this.request.start' | 'install pending' | 'write query and delimiter' | 'observe pending' | 'delimiter invokes finish' |
  'this.request.end (clear pending)' | 'resolve request Promise' | 'continuation adopts settled request' | 'queue-tail reaction settles';
export interface Instruction { op: Opcode; source: Loc }
export interface SessionFragment {
  instructions: Record<Handler, Instruction[]>;
  receiver: 'queue' | 'direct' | 'resolved';
  publishTail: boolean;
  sites: Record<'initial' | 'run' | 'requestCall' | 'tail' | 'returned' | 'request' | 'install' | 'write' |
    'listener' | 'selectPending' | 'reply' | 'cleanup' | 'resolve', Loc>;
}

function classMembers(file: ts.SourceFile) {
  let cls: ts.ClassDeclaration | undefined;
  let spawn = false, uuid = false;
  for (const s of file.statements) {
    if (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) continue;
    if (ts.isImportDeclaration(s)) {
      if (!spawn && matches(s, "import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'")) spawn = true;
      else if (!uuid && matches(s, "import { randomUUID } from 'node:crypto'")) uuid = true;
      else need(false, s, 'missing semantics for session runtime import or shadowed built-in');
      continue;
    }
    need(!cls && ts.isClassDeclaration(s) && s.name?.text === 'Z3Session' && s.modifiers?.length === 1 &&
      s.modifiers[0].kind === ts.SyntaxKind.ExportKeyword && !s.heritageClauses, s,
      'expected exported Z3Session class without additional module execution or inheritance');
    cls = s as ts.ClassDeclaration;
  }
  need(spawn && uuid, file, 'missing Node child_process or crypto binding');
  const declaration = need(cls, file, 'missing exported Z3Session implementation');
  const members = new Map<string, ts.ClassElement>();
  for (const m of declaration.members) {
    const name = ts.isConstructorDeclaration(m) ? 'constructor' : m.name?.getText();
    need(name && ['child','pending','idle','queue','constructor','run','start','request'].includes(name) && !members.has(name), m,
      'additional or ambiguous class initialization, dispatch, or member effects');
    members.set(name!, m);
  }
  function member(name: string) { return need(members.get(name), declaration, `missing Z3Session.${name} semantics`); }
  for (const [name, syntax] of Object.entries({ child: 'private child?: ChildProcessWithoutNullStreams', pending: 'private pending?: Request',
    idle: 'private idle?: NodeJS.Timeout', queue: 'private queue: Promise<void> = Promise.resolve()',
    constructor: 'constructor(private executable: string) {}' })) {
    const n = member(name);
    need(memberMatches(n, syntax), n, `unsupported ${name} initialization or Promise binding`);
  }
  function method(name: string, params: string[]) {
    const n = member(name);
    const m = need(ts.isMethodDeclaration(n) && n, n, `missing ${name} method`);
    need(!m.asteriskToken && m.modifiers?.every(mod => mod.kind === ts.SyntaxKind.PrivateKeyword) !== false &&
      m.parameters.length === params.length && m.parameters.every((p,i) => !p.initializer && !p.modifiers?.length && !p.dotDotDotToken && p.name.getText() === params[i]), m,
      `unsupported ${name} method invocation semantics`);
    return need(m.body, m, `missing ${name} implementation`);
  }
  return { member, method };
}

function lowerRun(body: ts.Block) {
  const stmts = body.statements;
  need(stmts.length > 0 && stmts.length <= 3, body, 'unsupported scheduling statements in run');
  const first = stmts[0];
  const direct = matches(first, 'return this.request(query, timeout)');
  if (direct && stmts.length === 1) return { receiver: 'direct' as const, publishTail: false, call: first, tail: first, returned: first };
  const { $next, $expr } = statement(first, 'const $next = $expr', 'missing source-bound Promise creation in run');
  need(ts.isIdentifier($next), $next, 'missing next Promise binding');
  const name = $next.getText();
  need(!name.startsWith('$') && !['Promise','query','timeout'].includes(name), $next, 'shadowed or unsupported binding in run');
  let receiver: SessionFragment['receiver'];
  let call: ts.Node = $expr;
  const init = (first as ts.VariableStatement).declarationList.declarations[0];
  if (matches(first, `const ${name} = this.request(query, timeout)`)) receiver = 'direct';
  else {
    const queued = matches(first, `const ${name} = this.queue.then(() => this.request(query, timeout))`);
    const ready = matches(first, `const ${name} = Promise.resolve().then(() => this.request(query, timeout))`);
    need(queued || ready, $expr, 'missing Promise receiver, continuation return/adoption, or request-call semantics');
    receiver = queued ? 'queue' : 'resolved';
    call = (((init.initializer as ts.CallExpression).arguments[0]) as ts.ArrowFunction).body;
  }
  const publishTail = stmts.length === 3;
  if (publishTail) statement(stmts[1], `this.queue = ${name}.then(() => {}, () => {})`, 'missing queue-tail then or settlement handler semantics');
  const returned = stmts[stmts.length - 1];
  statement(returned, `return ${name}`, 'run must return its source-bound request Promise');
  return { receiver, publishTail, call, tail: publishTail ? stmts[1] : returned, returned };
}

// Only the delimited stdout event is enabled by this specification. Other registered
// callbacks must be deferred arrows. Their bodies never run within this environment.
function lowerListener(body: ts.Block) {
  const s = body.statements;
  need(s.length === 9, body, 'unsupported child startup, callback registration, or reply environment');
  statement(s[0], "const child = spawn(this.executable, ['-in', '-smt2'], { stdio: 'pipe' })", 'missing subprocess construction');
  statement(s[1], 'this.child = child', 'missing session child identity');
  statement(s[2], 'const fail = $callback', 'unsupported synchronous effects in failure callback setup');
  statement(s[3], "child.once('error', $callback)", 'missing error-listener registration semantics');
  statement(s[4], "child.once('close', $callback)", 'missing close-listener registration semantics');
  statement(s[5], "child.stdin.on('error', $callback)", 'missing stdin-listener registration semantics');
  statement(s[6], "child.stderr.setEncoding('utf8').on('data', $callback)", 'missing stderr-listener registration semantics');
  const { $listener } = statement(s[7], "child.stdout.setEncoding('utf8').on('data', $listener)", 'missing stdout reply listener');
  statement(s[8], 'return child', 'missing subprocess return');
  const callback = block($listener, ['part'], 6, 'unsupported stdout callback control flow');
  statement(callback[0], 'const r = this.pending', 'missing pending request observation on reply');
  statement(callback[1], 'if (child !== this.child || !r) return', 'missing reply guard for session child and pending request');
  statement(callback[2], 'r.stdout += part', 'missing output accumulation');
  statement(callback[3], "if (r.stdout.length > 16 * 1024 * 1024) return fail('Z3 response exceeded the output limit')", 'unsupported stdout reply limit or failure path');
  statement(callback[4], "const ending = r.marker + '\\n'", 'missing request delimiter binding');
  statement(callback[5], 'if (r.stdout.endsWith(ending)) r.finish({ stdout: r.stdout.slice(0, -ending.length), stderr: r.stderr, code: null, signal: null, delimited: true })',
    'missing guarded environment reply to the observed pending request');
  return { listener: location(s[7]), selectPending: location(callback[0]), reply: location(callback[5]) };
}

function lowerRequest(body: ts.Block) {
  const s = body.statements;
  need(s.length === 3, body, 'unsupported request setup or Promise executor');
  statement(s[0], 'clearTimeout(this.idle)', 'missing idle cancellation');
  statement(s[1], 'const child = this.child ?? this.start()', 'missing child reuse or startup');
  const { $executor } = statement(s[2], 'return new Promise($executor)', 'missing request Promise return and executor');
  const exec = block($executor, ['resolve'], 4, 'missing request installation, IO, or executor semantics');
  statement(exec[0], "const marker = 'vv_end_' + randomUUID()", 'missing unique delimited request identifier');
  statement(exec[1], 'const timer = setTimeout($callback, timeout + 2000)', 'unsupported timeout setup');
  const { $finish } = statement(exec[2], "this.pending = {marker, stdout: '', stderr: '', finish: $finish}", 'missing source-bound pending slot installation');
  const finish = block($finish, ['reply'], 4, 'missing pending cleanup or settlement of request Promise');
  statement(finish[0], 'clearTimeout(timer)', 'missing request timer cleanup');
  statement(finish[1], 'this.pending = undefined', 'missing pending-slot cleanup before request settlement');
  statement(finish[2], 'if (this.child === child) { this.idle = setTimeout($callback, 100); }', 'unsupported idle timer effects during request cleanup');
  statement(finish[3], 'resolve(reply)', 'missing Promise resolution after pending cleanup');
  statement(exec[3], `child.stdin.write('(reset)\\n' + query + '(echo "' + marker + '\")\\n')`, 'missing delimited request write to the environment');
  return { install: location(exec[2]), cleanup: location(finish[1]), resolve: location(finish[3]), write: location(exec[3]) };
}

export function lowerSession(file: ts.SourceFile): SessionFragment {
  const { member, method } = classMembers(file);
  const run = method('run', ['query', 'timeout']);
  const request = method('request', ['query', 'timeout']);
  const { receiver, publishTail, call, tail, returned } = lowerRun(run);
  const sites = { initial: location(member('queue')), run: location(member('run')),
    requestCall: location(call), tail: location(tail), returned: location(returned), request: location(member('request')),
    ...lowerListener(method('start', [])), ...lowerRequest(request) };
  const instruction = (op: Opcode, site: keyof typeof sites): Instruction => ({ op, source: sites[site] });
  const enter = instruction('call request', 'requestCall');
  return { receiver, publishTail, sites, instructions: {
    run: [instruction('submit run', 'run'), receiver === 'direct' ? enter : instruction('register Promise continuation', 'requestCall'),
      ...(publishTail ? [instruction('publish queue tail', 'tail')] : []), instruction('return run Promise', 'returned')],
    continuation: [enter],
    request: [instruction('this.request.start', 'requestCall'), instruction('install pending', 'install'),
      instruction('write query and delimiter', 'write')],
    reply: [instruction('observe pending', 'selectPending'), instruction('delimiter invokes finish', 'reply'),
      instruction('this.request.end (clear pending)', 'cleanup'), instruction('resolve request Promise', 'resolve')],
    adopt: [instruction('continuation adopts settled request', 'requestCall')],
    release: publishTail ? [instruction('queue-tail reaction settles', 'tail')] : [],
  } };
}
