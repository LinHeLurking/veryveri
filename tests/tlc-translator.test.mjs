import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { defaults } from '../dist/config.js';
import { extract } from '../dist/frontends/index.js';
import { buildGraph } from '../dist/machine/graph.js';
import { formula, parseSpec } from '../dist/machine/spec.js';
import { generate, outcome, runTlc } from '../dist/machine/tlc.js';
import { parallel } from '../scripts/parallel.mjs';

const file = 'src/machine/tlc.ts';
const production = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
function change(from, to) {
  assert.equal(production.split(from).length, 2, 'mutation must target exactly one production expression');
  return production.replace(from, to);
}
const mutants = {
  old: change(
    'return { entry: true, allowOld: false, valid: allowOld }',
    'return { entry, allowOld: false, valid: allowOld }',
  ),
  subtraction: change(
    'return `(${left} ${token} ${right})`',
    'return op === "-" ? `(${right} - ${left})` : `(${left} ${token} ${right})`',
  ),
  boundary: change('${entries}}) => ${onEntry}', '${entries}}) => ${onExit}'),
};
const wrongReference = change('return stateReference(index, scope.entry);', 'return stateReference(index, !scope.entry);');
async function compiler(source, name = 'generate') {
  if (source === production && name === 'generate') return generate;
  // This module has only Node built-in runtime imports. Keep the mutants in memory.
  const output = ts.transpileModule(name === 'predicate' ? source + '\nexport { predicate };' : source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  return (await import('data:text/javascript;base64,' + Buffer.from(output).toString('base64')))[name];
}

test('predicate selects the mapped field and entry or exit snapshot', async () => {
  const correct = await compiler(production, 'predicate');
  const mutated = await compiler(wrongReference, 'predicate');
  const fields = { first: '0', second: '1' };
  for (const [name, slot] of Object.entries(fields)) {
    const variable = { op: 'var', value: name, args: [] };
    for (const old of [false, true]) for (const entry of [false, true]) {
      const expression = old ? { op: 'old', args: [variable] } : variable;
      const expected = (old || entry ? 'Entry' : 'Value') + slot + '[node]';
      assert.equal(correct(expression, fields, entry, true), expected);
      assert.notEqual(mutated(expression, fields, entry, true), expected);
    }
  }
});

function clock(sourceLanguage) {
  const lines = [
    '@module Clock',
    'state ready = s.ready',
    'state count = s.count',
    'init ready = True',
    'init count = 0',
    'operations: advance',
    'atomic: advance',
    'invariant OneStep on advance[return]: old(count) == 2 or count - old(count) == 1',
    'invariant Enter on advance[entry]: count == old(count)',
  ];
  const path = 'clock.' + sourceLanguage;
  const source =
    sourceLanguage === 'ts'
      ? '/**\n' +
        lines.map((line) => ' * ' + line).join('\n') +
        '\n */\ninterface State { ready:boolean; count:bigint }\nfunction advance(s:State){if(s.count<2n) s.count=s.count+1n;}'
      : '"""\n' +
        lines.join('\n') +
        '\n"""\nfrom dataclasses import dataclass\n@dataclass\nclass State:\n    ready:bool\n    count:int\ndef advance(s:State):\n    if s.count<2: s.count=s.count+1';
  const sources = new Map([[path, source]]),
    irs = extract([path], sources);
  const spec = parseSpec(irs[0], source),
    graph = buildGraph(spec, irs[0], irs, defaults);
  assert.deepEqual(spec.gaps, []);
  assert.equal(graph.gap, undefined);
  return { path, spec, graph };
}

for (const language of ['ts', 'py'])
  test('real TLC distinguishes the entry snapshot from the return value for ' + language, async () => {
    const { path, spec, graph } = clock(language);
    const run = async (source, goal) => {
      const compile = await compiler(source);
      const { tla, cfg } = compile(spec, graph, goal, defaults.fairness);
      assert.match(cfg, /INVARIANT Claim/);
      const evidence = outcome(await runTlc(tla, cfg, defaults.timeoutMs), graph, goal);
      return { tla, evidence };
    };
    const [step, entry] = spec.goals;
    await parallel([step, entry].map((goal) => async () => {
      const { tla, evidence } = await run(production, goal);
      assert.equal(evidence.passed, true, JSON.stringify(evidence));
      assert.equal(evidence.stats.distinct, 4);
      assert.match(tla, /Value1 == <<0, 1, 2, 2>>/);
      assert.match(tla, /Entry1 == <<0, 0, 1, 2>>/);
      if (goal === step) assert.match(tla, /Value1\[node\] - Entry1\[node\]/);
    }));
    await parallel([
      [mutants.old, step],
      [mutants.subtraction, step],
      [mutants.boundary, entry],
      [wrongReference, step],
    ].map(([source, goal]) => async () => {
      const { evidence } = await run(source, goal);
      assert.ok(evidence.counterexample, JSON.stringify(evidence));
      const final = evidence.counterexample.trace.at(-1);
      assert.equal(final.source.file, path);
      assert.equal(final.operation, path + '::advance');
      assert.deepEqual([final.entry_state.count, final.state.count], [0, 1]);
      assert.equal(final.event, 'return');
    }));
    for (const [selector, text] of [
      [undefined, 'old(count) == 0'],
      ['advance', 'old(old(count)) == 0'],
    ]) {
      const invalid = { ...step, selector, predicates: [formula(text, step.loc)] };
      assert.throws(
        () => generate(spec, graph, invalid, true),
        /old is defined only on operation boundaries/,
      );
    }
  });
