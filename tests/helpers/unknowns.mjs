import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { analyze } from './analysis.mjs';
import { cases, pyPrelude, tsPrelude } from '../fixtures/unknowns/cases.mjs';

const baseline = readFileSync(new URL('../fixtures/unknowns/baseline.jsonl', import.meta.url), 'utf8')
  .trimEnd()
  .split('\n')
  .map(JSON.parse);
function python(value) {
  if (value === null) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (Array.isArray(value)) return '[' + value.map(python).join(', ') + ']';
  if (typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .map(([k, v]) => python(k) + ': ' + python(v))
        .join(', ') +
      '}'
    );
  return JSON.stringify(value);
}
function fixture(c, py) {
  const matches = baseline.filter((row) => row.id.startsWith('claim-' + c.id));
  assert.equal(matches.length, 1, 'ambiguous or missing claim ' + c.id);
  const claim = matches[0];
  const [params, body] = py ? c.py : c.ts;
  const value = py ? python : JSON.stringify;
  const expected = py && Object.hasOwn(c, 'pyExpected') ? c.pyExpected : c.expected;
  const args = (py ? c.pyArguments : c.tsArguments) ?? c.input.map((arg) => value(arg)).join(', ');
  const names = (params ? params.split(', ') : []).map((p) => p.split(':')[0]);
  const guard = c.guard
    ? c.guard[Number(py)]
    : names.map((n, i) => n + (py ? ' == ' : ' === ') + value(c.input[i])).join(py ? ' and ' : ' && ');
  const name = 'case_' + claim.id.slice(6).replaceAll('-', '_');
  const asyncPrefix = c.async ? 'async ' : '';
  const requirement = guard ? 'require ' + guard : '';
  const ensure =
    'ensure ' + (c.ensure ? c.ensure[Number(py)] : 'result ' + (py ? '== ' : '=== ') + value(expected));
  const source = py
    ? `${asyncPrefix}def ${name}(${params}):\n    """\n    @contract\n    ${requirement}\n    ${ensure}\n    """\n${body
        .split('\n')
        .map((s) => '    ' + s)
        .join('\n')}`
    : `/** @contract\n * ${requirement}\n * ${ensure}\n */\n${asyncPrefix}function ${name}(${params}) {\n${body}\n}`;
  return {
    name,
    claim,
    source,
    invocation: py && c.async ? 'asyncio.run(' + name + '(' + args + '))' : name + '(' + args + ')',
    expected,
    gap: py ? c.pyGap : c.tsGap,
  };
}

export function runUnknownCases(py) {
  const language = py ? 'Python' : 'TypeScript';
  test('archived unknown cases in ' + language, async (t) => {
    const specs = cases.map((c) => fixture(c, py));
    assert.equal(specs.length, baseline.length);
    assert.deepEqual(new Set(specs.map((s) => s.claim.id)), new Set(baseline.map((s) => s.id)));
    const source = [py ? pyPrelude : tsPrelude, ...specs.map((s) => s.source)].join('\n\n');
    const invocations = specs.map((s) => s.invocation).join(',\n');
    const outputs = py
      ? JSON.parse(
          execFileSync('python3', ['-I', '-'], {
            input: source + '\nimport asyncio, json\nprint(json.dumps([' + invocations + ']))',
            encoding: 'utf8',
          }),
        )
      : JSON.parse(
          await vm.runInNewContext(
            ts.transpileModule(
              source +
                '\nasync function runFixtures(){ return JSON.stringify(await Promise.all([' +
                invocations +
                '])); }',
              {
                compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
              },
            ).outputText + '\nrunFixtures()',
            {
              exports: {},
              structuredClone,
              process: { env: {} },
              require(name) {
                assert.ok(
                  [
                    'typescript',
                    'node:path',
                    'node:fs',
                    'node:crypto',
                    'node:process',
                    'node:os',
                    'node:util',
                  ].includes(name),
                  name,
                );
                return createRequire(import.meta.url)(name);
              },
            },
          ),
        );
    const rows = await analyze(source, py ? 'regressions.py' : 'regressions.ts');
    for (const [i, s] of specs.entries())
      await t.test(s.claim.id + ' ' + s.claim.symbol, () => {
        assert.deepEqual(outputs[i], s.expected);
        const evidence = rows(s.name);
        assert.ok(evidence.length);
        const details = JSON.stringify(
          evidence.map((r) => ({
            result: r.policy_result,
            reason: r.stop_reason,
            gaps: r.coverage_gaps,
            witness: r.counterexample,
          })),
        );
        if (s.gap) {
          const expected = Array.isArray(s.gap) ? s.gap : [s.gap];
          const unknown = evidence.filter((r) => r.policy_result === 'unknown');
          const reasons = new Set(unknown.flatMap((r) => r.coverage_gaps));
          assert.ok(
            evidence.every(
              (r) => r.policy_result === 'unknown' || (r.completion && r.policy_result === 'satisfied'),
            ),
            details,
          );
          assert.ok(
            unknown.every((r) => r.counterexample === null && r.coverage_gaps.length),
            details,
          );
          assert.ok(
            expected.every((pattern) => [...reasons].some((reason) => pattern.test(reason))),
            details,
          );
          assert.ok(
            [...reasons].every((reason) => expected.some((pattern) => pattern.test(reason))),
            details,
          );
        } else {
          assert.ok(
            evidence.every((r) => r.policy_result === 'satisfied' && r.completion),
            details,
          );
          assert.ok(
            evidence.some(
              (r) =>
                r.applicability === 'normal return on legal inputs' &&
                !r.stop_reason.startsWith('unreachable exit') &&
                r.own_level !== 'vacuous',
            ),
            details,
          );
        }
      });
  });
}
