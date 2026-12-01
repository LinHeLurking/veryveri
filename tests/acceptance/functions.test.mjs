import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sample = (name) => readFileSync(join(root, 'examples/functions', name), 'utf8');
const hash = (text) => createHash('sha256').update(text).digest('hex');
const bad = (row) => row.policy_result === 'violated';
const ok = (row) => ['satisfied', 'accepted_with_downgrade'].includes(row.policy_result);
const text = (data) => JSON.stringify(data);
function select(report, name, fragment) {
  return report.evidence.filter(
    (row) => row.symbol.endsWith(`::${name}`) && (!fragment || row.predicate.includes(fragment)),
  );
}
function run(t, label, files, config = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'veryveri-functions-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(cwd, name), source);
  writeFileSync(join(cwd, 'config.json'), JSON.stringify(config));
  const out = process.env.VERYVERI_ACCEPTANCE_OUT
    ? resolve(process.env.VERYVERI_ACCEPTANCE_OUT, label)
    : join(cwd, 'run');
  execFileSync(
    process.execPath,
    [join(root, 'dist/cli.js'), 'check', ...Object.keys(files), '--out', out, '--config', 'config.json'],
    { cwd, timeout: 180000 },
  );
  const report = JSON.parse(readFileSync(join(out, 'report.json')));
  assert.equal(report.schema_version, 1);
  assert.equal(new Set(report.evidence.map((e) => e.claim_id)).size, report.evidence.length);
  for (const [name, content] of Object.entries(files)) assert.equal(report.sources[name].sha256, hash(content));
  for (const e of report.evidence) {
    const loc = e.source_origin;
    assert.ok(loc.line > 0 && loc.line <= files[loc.file].split('\n').length, `${e.claim_id}: source`);
    assert.ok(e.scope && e.judgment && e.path_condition && e.observation_events && e.source_map.length);
    if (e.backend_artifact) {
      const path = join(out, e.backend_artifact);
      assert.ok(existsSync(path));
      assert.equal(hash(readFileSync(path)), report.artifacts[e.backend_artifact]);
    }
  }
  return report;
}

function mutate(source, before, after) {
  assert.equal(source.split(before).length, 2, `expected unique mutation site ${before}`);
  return source.replace(before, after);
}

// The executable fixture oracle uses the host language and independently stated expected values.
function executeWithdraw(language, source, broken) {
  if (language === 'py') {
    const oracle = `\nfor b in range(5):\n    for a in range(b+1):\n        r=withdraw(Account(b,'active'),a)\n        assert r.status=='active' and r.balance==b${broken ? '+' : '-'}a\nassert positive(0)==${broken ? '0' : '1'}\n`;
    execFileSync('python3', ['-I', '-c', source + oracle]);
  } else {
    const oracle = `\nfor(let b=0n;b<=4n;b++) for(let a=0n;a<=b;a++) {const r=withdraw({balance:b,status:'active'},a); if(r.status!=='active'||r.balance!==b${broken ? '+' : '-'}a) throw Error('balance');} if(positive(0n)!==${broken ? '0' : '1'}n) throw Error('boundary');`;
    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText + oracle,
    ]);
  }
}

test('双语提款及严格正数，变异与修复在同一有限域上比较', (t) => {
  const originals = {},
    mutants = {};
  for (const lang of ['py', 'ts']) {
    const name = `withdraw.${lang}`;
    originals[name] = sample(name);
    const lhs = lang === 'py' ? 'balance=account.balance - amount' : 'balance: account.balance - amount';
    const boundary = lang === 'py' ? 'if n > 0:' : 'if (n > 0n)';
    mutants[name] = mutate(
      mutate(originals[name], lhs, lhs.replace('-', '+')),
      boundary,
      boundary.replace('>', '>='),
    );
    executeWithdraw(lang, originals[name], false);
    executeWithdraw(lang, mutants[name], true);
  }
  const before = run(t, 'bilingual-fixed', originals),
    after = run(t, 'bilingual-mutants', mutants);
  for (const name of Object.keys(originals)) {
    for (const [fn, predicate] of [
      ['withdraw', 'result.balance'],
      ['positive', 'result >'],
    ]) {
      const rows = (r) => select(r, fn, predicate).filter((e) => e.source_origin.file === name);
      const success = rows(before).find((e) => ok(e) && e.effective_level === 'bounded_proved');
      const failure = rows(after).find((e) => bad(e) && e.counterexample && e.backend_artifact);
      assert.ok(success && failure, `missing successful or failing ${name} ${fn} evidence`);
      assert.deepEqual(failure.bounds, success.bounds);
      if (fn === 'positive') assert.match(text(failure.counterexample), /"n"\s*:\s*"?0\b/);
      assert.ok(!rows(before).some(bad));
    }
  }
});

test('除零、出口守护、拒绝时状态和 old 快照分别判定', (t) => {
  const source = sample('exits.py'),
    r = run(t, 'reject-and-snapshot', { 'exits.py': source });
  const divisionLine = source.split('\n').findIndex((l) => l.includes('n // divisor')) + 1;
  const div = select(r, 'quotient').find((e) => bad(e) && e.source_origin.line === divisionLine);
  assert.ok(div?.backend_artifact && div.counterexample);
  assert.match(text(div.counterexample), /"divisor"\s*:\s*"?0\b/);
  assert.ok(select(r, 'quotient', 'result >=').some((e) => ok(e) && e.own_level === 'runtime_checked'));
  assert.ok(
    !select(r, 'quotient').some(
      (e) => e.judgment.toLowerCase().includes('caller') && e.predicate.includes('divisor'),
    ),
  );
  assert.ok(select(r, 'debit', 'account.closed').some((e) => ok(e) && e.own_level === 'proved'));
  assert.ok(
    select(r, 'debit', 'old(').some(
      (e) => bad(e) && e.counterexample && e.observation_events.includes('reject'),
    ),
  );
  assert.ok(select(r, 'bad_snapshot', 'old(').some(bad));
  assert.ok(!select(r, 'bad_snapshot', 'old(').some((e) => ok(e) && e.own_level === 'runtime_checked'));
});

test('启用、捕获与移除 assert 的正常返回路径，调用方随源码变化', (t) => {
  const source = sample('exits.py');
  const cut = source.slice(source.indexOf('def guarded'), source.indexOf('@dataclass'));
  const guard = '    assert x >= 0\n    return x';
  const explicit = '    """\n    @contract\n    verify: runtime_checked\n    ensure result >= 0\n    """\n';
  const only = run(t, 'assert-enabled', { 'guards.py': mutate(cut, guard, explicit + guard) });
  assert.ok(select(only, 'guarded', 'result >=').some((e) => e.own_level === 'runtime_checked' && ok(e)));
  const caught = run(t, 'assert-caught', {
    'guards.py': mutate(
      cut,
      guard,
      explicit + '    try:\n        assert x >= 0\n    except AssertionError:\n        return x\n    return x',
    ),
  });
  const optimized = run(
    t,
    'assert-removed',
    { 'guards.py': mutate(cut, guard, explicit + guard) },
    { asserts: false },
  );
  for (const r of [caught, optimized])
    assert.ok(select(r, 'guarded', 'result >=').some((e) => bad(e) && e.counterexample));
  const good = run(t, 'implicit-guard', { 'guards.py': cut });
  const bypass = run(t, 'implicit-bypass', {
    'guards.py': mutate(cut, guard, '    if x == -1:\n        return x\n' + guard),
  });
  assert.ok(
    select(good, 'consumer', 'result >=').some(
      (e) => e.policy_result === 'unmet' && e.effective_level === 'runtime_checked' && e.dependencies.length,
    ),
  );
  assert.ok(select(bypass, 'consumer', 'result >=').some(bad));
});

test('矛盾前提、永不正常返回、分支局部反例及超时', (t) => {
  const source = sample('paths.py'),
    r = run(t, 'branches', { 'paths.py': source });
  const conflict = select(r, 'impossible').find(
    (e) =>
      bad(e) &&
      e.source_map.some((l) => source.split('\n')[l.line - 1].includes('require x >')) &&
      e.source_map.some((l) => source.split('\n')[l.line - 1].includes('require x <')),
  );
  assert.ok(conflict?.backend_artifact);
  assert.ok(select(r, 'never_returns', 'result >=').some((e) => bad(e) && /never/i.test(text(e))));
  const branches = select(r, 'classified', 'result >');
  assert.ok(branches.some((e) => ok(e) && e.effective_level === 'proved'));
  const failed = branches.filter((e) => bad(e) && e.counterexample);
  assert.equal(failed.length, 2);
  assert.notEqual(failed[0].path_condition, failed[1].path_condition);
  assert.ok(branches.some((e) => e.coverage_gaps.length > 0 && /external|opaque|unknown/i.test(text(e))));
  const timeout = run(t, 'solver-timeout', { 'paths.py': source }, { timeout_ms: 0 });
  assert.ok(timeout.evidence.some((e) => !e.completion && /timeout|time budget/i.test(text(e.coverage_gaps))));
  assert.ok(!timeout.evidence.some((e) => e.own_level === 'proved' && ok(e)));
});

test('证据仅用于适用范围与性质，源代码摘要使旧审计失效', (t) => {
  const source = sample('dependencies.ts'),
    files = { 'dependencies.ts': source };
  const r = run(t, 'trust-unaudited', files);
  const assumed = select(r, 'invoice', 'result >=').find((e) => ok(e) && e.risk_paths?.length);
  assert.ok(assumed);
  const s = assumed.risk_paths[0].trusted_scope;
  assert.equal(s.audit_status, 'unaudited');
  assert.ok(s.reason && s.loc.line && s.contract.includes('result >=') && s.symbol.endsWith('::fee'));
  assert.ok(select(r, 'invoice', 'amount + 1n').some((e) => ok(e) && !e.trusted_scopes.length));
  const outside = select(r, 'outside', 'result ===');
  assert.ok(
    outside.some((e) => !ok(e)),
    'amount=101 must not inherit the bounded certificate',
  );
  const config = { trust: 'approved', audits: { [s.symbol]: s.digest } };
  const approved = run(t, 'trust-approved', files, config);
  assert.ok(
    select(approved, 'invoice', 'result >=').some(
      (e) => ok(e) && e.trusted_scopes.some((s) => s.audit_status === 'approved'),
    ),
  );
  const stale = run(
    t,
    'trust-stale',
    { 'dependencies.ts': mutate(source, 'return platformFee(n);', 'return platformFee(n + 1n);') },
    config,
  );
  assert.ok(
    select(stale, 'invoice', 'result >=').some(
      (e) => e.policy_result === 'unmet' && e.trusted_scopes.some((s) => s.audit_status === 'stale'),
    ),
  );
});
