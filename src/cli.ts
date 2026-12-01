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
  veryveri check [file|directory ...] [--config veryveri.json] [--out .veryveri] [--details] [--json]
  veryveri show REPORT.json [--claim ID|SYMBOL] [--json]

check discovers Python and TypeScript sources in the current directory by default.
show reads the saved analysis, including its pinned source and checker artifact references.
Exit codes: 0 report generated or displayed, 2 input or operational error.`;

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
  if (command !== 'check' && command !== 'show') throw Error(`unknown command ${command}`);
  const paths: string[] = [];
  let directory = '.veryveri',
    details = false,
    json = false,
    configFile: string | undefined,
    claim: string | undefined;
  for (let i = 0; i < rest.length; ++i) {
    const arg = rest[i];
    if (arg === '--details') details = true;
    else if (arg === '--json') json = true;
    else if (arg === '--out' || arg === '--config' || arg === '--claim') {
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
  const sources = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]));
  const store = archive(directory);
  const sourceIndex = Object.fromEntries(
    [...sources].map(([file, text]) => [
      file,
      { sha256: digest(text), artifact: store.artifact(basename(file), text) },
    ]),
  );
  const ir = extract(files, sources);
  const irArtifact = store.artifact('source-ir.json', JSON.stringify(ir));
  const ctx = { config, sources, artifact: store.artifact };
  const functions = await analyzeFunctions(ir, ctx);
  const machines = await analyzeMachines(ir, ctx);
  const evidence = finalizeEvidence([...functions, ...machines], config);
  const report: Report = {
    schema_version: 1,
    version,
    config,
    sources: sourceIndex,
    ir_artifact: irArtifact,
    artifacts: store.artifacts,
    evidence,
    diagnostics: ir.flatMap((s) => s.diagnostics),
    tool_versions: { node: process.version, typescript: ts.version },
  };
  const history = store.save(report);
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
