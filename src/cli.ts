#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import ts from 'typescript';
import { extract } from './frontends/index.js';
import { analyzeFunctions } from './function/index.js';
import { analyzeMachines } from './machine/index.js';
import { finalizeEvidence } from './evidence/index.js';
import { loadConfig } from './config.js';
import { archive, digest, discover, openReport, render } from './report.js';
import type { Report } from './report.js';

const version = '0.1.0-snapshot';
const usage = `veryveri ${version}
  veryveri test [file|directory ...] [--mode symbolic|all] [--config FILE] [--out DIR] [--details] [--json]
  veryveri check [file|directory ...] [--config veryveri.json] [--out .veryveri] [--details] [--json]
  veryveri show REPORT.json [--claim ID|SYMBOL] [--json]
  veryveri replay LEAN-ARCHIVE.json [--current]

check discovers Python and TypeScript sources in the current directory by default.
show reads the saved analysis, including its pinned source and checker artifact references.
test checks source-declared properties and state machines. Both symbolic (default) and all run the verification backends.
Exit codes: 0 report generated or displayed, 1 test found a violation, 2 input or operational error.
Inspect the recorded scope and unknown obligations to determine proof coverage.`;

async function main(args: string[]) {
  const [command, ...rest] = args;
  if (!command || args.includes('--help') || command === '-h') {
    console.log(usage);
    return;
  }
  if (command === '--version') {
    console.log(version);
    return;
  }
  if (command === 'replay') {
    const current = rest.length === 2 && rest[1] === '--current';
    if ((!current && rest.length !== 1) || rest[0].startsWith('-'))
      throw Error('replay requires a Lean proof archive followed by optional --current');
    const { replayLeanArchive } = await import('./properties/lean/index.js');
    const result = await replayLeanArchive(rest[0], undefined, undefined, current);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (!['test', 'check', 'show'].includes(command)) throw Error(`unknown command ${command}`);
  const paths: string[] = [];
  let mode: 'symbolic' | 'all' = 'symbolic';
  let directory = '.veryveri',
    details = false,
    json = false,
    configFile: string | undefined,
    claim: string | undefined;
  for (let i = 0; i < rest.length; ++i) {
    const arg = rest[i];
    if (arg === '--details') details = true;
    else if (arg === '--json') json = true;
    else if (arg === '--mode' && command === 'test') {
      const value = rest[++i];
      if (value === 'examples' || value === 'finite') throw Error(`Unsupported test mode '${value}'. Use symbolic or all.`);
      if (value !== 'symbolic' && value !== 'all') throw Error('--mode requires symbolic or all');
      mode = value;
    } else if (arg === '--out' || arg === '--config' || arg === '--claim') {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw Error(`${arg} requires a value`);
      if (arg === '--out') directory = value;
      else if (arg === '--config') configFile = value;
      else claim = value;
    } else if (arg.startsWith('-')) throw Error(`unknown option ${arg}`);
    else paths.push(arg);
  }
  if (command === 'show') {
    if (paths.length !== 1) throw Error('show requires one report path');
    const report = openReport(paths[0]);
    const formatted = render(report, true, claim);
    if (claim)
      report.evidence = report.evidence.filter(
        (e) => e.claim_id === claim || e.symbol === claim || e.symbol.endsWith(`::${claim}`),
      );
    console.log(json ? JSON.stringify(report, null, 2) : formatted);
    return;
  }
  const config = loadConfig(configFile ?? (existsSync('veryveri.json') ? 'veryveri.json' : undefined));
  const files = discover(paths, directory);
  if (!files.length) throw Error('no Python or TypeScript input files');
  const sources = new Map<string, string>();
  const store = archive(directory);
  const ctx = { config, sources, artifact: store.artifact };
  let analysis;
  if (command === 'test') {
    const { collectTests, analyzeTests } = await import('./properties/index.js');
    const entries = collectTests(files, ctx, paths);
    analysis = await analyzeTests(entries, ctx);
  } else {
    const { checkReturnContracts } = await import('./properties/contracts.js');
    for (const file of files) sources.set(file, readFileSync(file, 'utf8'));
    const ir = extract(files, sources);
    const functions = await checkReturnContracts(ir, await analyzeFunctions(ir, ctx), ctx);
    analysis = {ir, rows: [...functions, ...await analyzeMachines(ir, ctx)],
      diagnostics: ir.flatMap(module => module.diagnostics)};
  }
  const sourceIndex = Object.fromEntries([...sources].map(([file, text]) => [file,
    { sha256: digest(text), artifact: store.artifact(basename(file), text) },
  ]));
  const irArtifact = store.artifact(command === 'test' ? 'test-ir.json' : 'source-ir.json', JSON.stringify(analysis.ir));
  const evidence = finalizeEvidence(analysis.rows, config);
  const report: Report = {
    schema_version: 1,
    version,
    config,
    sources: sourceIndex,
    ir_artifact: irArtifact,
    artifacts: store.artifacts,
    evidence,
    diagnostics: analysis.diagnostics,
    ...(command === 'test' && { test_mode: mode }),
    tool_versions: { node: process.version, typescript: ts.version },
  };
  const history = store.save(report);
  if (command === 'test' && evidence.some(row => row.policy_result === 'violated')) process.exitCode = 1;
  console.log(
    json
      ? JSON.stringify(report, null, 2)
      : `${render(report, details, claim)}\nReport ${resolve(directory, 'report.json')}\nSnapshot ${join(directory, history)}`,
  );
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(`veryveri: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
});
