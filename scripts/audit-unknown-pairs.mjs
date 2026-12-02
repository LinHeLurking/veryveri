// Run after build: node scripts/audit-unknown-pairs.mjs REPORT > audit.jsonl
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { parseOutput } from '../dist/function/solver.js';
import { cases } from '../tests/fixtures/unknowns/cases.mjs';

const root = new URL('../tests/fixtures/unknowns/', import.meta.url);
const read = (name) => readFileSync(new URL(name, root), 'utf8');
const baseline = read('baseline.jsonl').trim().split('\n').map(JSON.parse);
const domains = JSON.parse(read('domains.json'));
const baselineSources = JSON.parse(read('baseline-sources.json'));
const report = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const sourceHashes = new Map();
for (const [file, source] of Object.entries(report.sources)) {
  const archived = resolve(dirname(process.argv[2]), source.artifact);
  const hash = createHash('sha256').update(readFileSync(archived)).digest('hex');
  if (hash !== source.sha256) throw Error('Archived source hash mismatch: ' + file);
  sourceHashes.set(file, hash);
}
const current = report.evidence.filter((row) => row.policy_result === 'unknown');

// Only rewrite Boolean identities and alpha-rename solver variables whose source
// label is unique. In particular, never use string replacement inside SMT literals.
function condition(path) {
  const [tree, ...extra] = parseOutput(path);
  if (!tree || extra.length) return path;
  const symbols = new Map();
  function visit(expr) {
    if (Array.isArray(expr)) return expr.forEach(visit);
    const match = /^v[0-9]+_(.+)$/.exec(expr);
    if (match) {
      const bucket = symbols.get(match[1]) ?? new Set();
      bucket.add(expr);
      symbols.set(match[1], bucket);
    }
  }
  visit(tree);
  function normalize(expr) {
    if (!Array.isArray(expr)) {
      const label = /^v[0-9]+_(.+)$/.exec(expr)?.[1];
      return label && symbols.get(label)?.size === 1 ? '@source:' + label : expr;
    }
    const [op, ...raw] = expr;
    const args = raw.map(normalize);
    if (op === 'not') {
      if (args[0] === 'true') return 'false';
      if (args[0] === 'false') return 'true';
      if (Array.isArray(args[0]) && args[0][0] === 'not') return args[0][1];
    }
    if (op === 'and' || op === 'or') {
      const identity = op === 'and' ? 'true' : 'false',
        zero = op === 'and' ? 'false' : 'true';
      const terms = args.flatMap((a) => (Array.isArray(a) && a[0] === op ? a.slice(1) : [a]));
      if (terms.includes(zero)) return zero;
      const unique = [...new Set(terms.filter((a) => a !== identity).map((item) => JSON.stringify(item)))]
        .sort()
        .map((s) => JSON.parse(s));
      return !unique.length ? identity : unique.length === 1 ? unique[0] : [op, ...unique];
    }
    return [op, ...args];
  }
  return JSON.stringify(normalize(tree));
}

const locations = new Map();
const originalCases = new Map();
for (const test of cases) {
  const matches = baseline.filter((r) => r.id.startsWith('claim-' + test.id));
  if (matches.length !== 1) throw Error('Missing or ambiguous fixture ' + test.id);
  originalCases.set(matches[0].id, test);
  const file = matches[0].symbol.split('::')[0];
  locations.set(matches[0].id, {
    file,
    hash: baselineSources[file],
    suite: 'unknowns-{typescript,python}.test.mjs',
    selector: test.id,
  });
}
for (const [manifest, suite] of [
  ['sequence-closures.json', 'sequence-closures.test.mjs'],
  ['optional-callables.json', 'sequence-closures.test.mjs'],
  ['solver-labels.json', 'solver-labels.test.mjs'],
  ['process-arguments.json', 'process-arguments.test.mjs'],
  ['syntax-domains.json', 'syntax-domains.test.mjs'],
]) {
  const data = JSON.parse(read(manifest));
  for (const example of data.examples ?? data) {
    const file = example.site?.file ?? data.source;
    const hash = example.site?.version ?? data.sha256;
    locations.set(example.id, { file, hash, suite, selector: example.id });
    for (const branch of example.observedAt ?? [])
      if (!locations.has(branch.id))
        locations.set(branch.id, {
          file: branch.site.file,
          hash: branch.site.version,
          suite,
          selector: example.id,
        });
  }
}
// Dedicated paired tests name these two ids in their test titles.
locations.set('claim-f2ac19b023b0534d3b1f2744-6f14eb415d', {
  file: 'src/machine/graph.ts',
  hash: baselineSources['src/machine/graph.ts'],
  suite: 'selection.test.mjs',
  selector: 'f2ac19b',
});
locations.set('claim-dcd27f3e4e270df65e2550fd-24bc661caa', {
  file: 'src/machine/tlc.ts',
  hash: baselineSources['src/machine/tlc.ts'],
  suite: 'selection.test.mjs',
  selector: 'dcd27f3',
});
const old = baseline.map((row) => ({ ...row, condition: condition(row.path) }));
for (const row of current) {
  const site = row.source_origin;
  if (!site || site.version !== sourceHashes.get(site.file))
    throw Error('Unverified claim source: ' + row.claim_id);
  const baselineSource = baselineSources[site.file] === site.version;
  const loc = site && [site.file, site.line, site.column].join(':');
  const sameSymbol = old.filter((c) => c.symbol === row.symbol);
  const sameReason = sameSymbol.filter(
    (c) => row.coverage_gaps.length === 1 && row.coverage_gaps[0] === c.reason,
  );
  const shape = sameReason.filter(
    (c) =>
      c.scope === row.scope &&
      c.site === loc &&
      JSON.stringify(domains[c.inputs]) ===
        JSON.stringify(row.assumptions.filter((a) => /^(parameter types:|[\w$]+: \{)/.test(a))),
  );
  const normalized = condition(row.path_condition);
  const equivalent = baselineSource ? shape.filter((c) => c.condition === normalized) : [];
  const byId = locations.get(row.claim_id);
  const direct = byId?.file === site.file && byId.hash === site.version ? byId : undefined;
  const linked = direct ?? (equivalent.length === 1 ? locations.get(equivalent[0].id) : undefined);
  // Nearby operations and altered path conditions are candidates for inspection.
  // Only inherit a test when all compared source, type and path fields agree.
  const registration = direct
    ? baseline.some((c) => c.id === row.claim_id)
      ? 'original'
      : 'supplemental'
    : linked
      ? 'equivalent-path'
      : 'unregistered';
  const related = !baselineSource
    ? 'different-source'
    : equivalent.length
      ? 'same-path'
      : shape.length
        ? 'changed-path'
        : sameReason.length
          ? 'changed-scope-or-site'
          : 'changed-diagnostic';
  const matches = equivalent.length
    ? equivalent
    : shape.length
      ? shape
      : sameReason.length
        ? sameReason
        : sameSymbol;
  const expectedGaps = sameSymbol
    .filter((c) => {
      const fixture = originalCases.get(c.id);
      const gap = site.file.endsWith('.py') ? fixture.pyGap : fixture.tsGap;
      const patterns = Array.isArray(gap) ? gap : gap ? [gap] : [];
      return (
        row.coverage_gaps.length && row.coverage_gaps.every((reason) => patterns.some((p) => p.test(reason)))
      );
    })
    .map((c) => c.id);
  const out = {
    id: row.claim_id,
    symbol: row.symbol,
    site: loc,
    sourceHash: site.version,
    scope: row.scope,
    path: row.path_condition,
    reasons: row.coverage_gaps,
    registration,
    ...(linked ? { test: linked } : {}),
    baselineRelation: related,
    baselineCandidates: matches.map((c) => c.id),
    residualReasonMatches: expectedGaps,
  };
  process.stdout.write(JSON.stringify(out) + '\n');
}
