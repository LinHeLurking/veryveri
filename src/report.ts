import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import type { Config, Evidence, SourceIR } from './ir.js';

export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const ignored = new Set(['node_modules', 'dist', '__pycache__']);
/** @contract
 * ensure result === ((name.endsWith('.py') || name.endsWith('.ts') || name.endsWith('.mts') || name.endsWith('.cts') || name.endsWith('.tsx')) && !name.endsWith('.d.ts'))
 */
const isSource = (name: string) => /\.(?:py|(?:m|c)?ts|tsx)$/.test(name) && !name.endsWith('.d.ts');

export function discover(inputs: string[], out: string): string[] {
  const files = new Set<string>();
  function visit(path: string): void {
    if (statSync(path).isDirectory()) {
      if (existsSync(join(path, 'report.json')) && existsSync(join(path, 'artifacts'))) return;
      for (const child of readdirSync(path, { withFileTypes: true })) {
        const childPath = join(path, child.name);
        if (
          child.isSymbolicLink() ||
          child.name.startsWith('.') ||
          resolve(childPath) === resolve(out) ||
          (resolve(childPath) === resolve('evidence') && existsSync(join(childPath, 'snapshot.json')))
        )
          continue;
        if (child.isDirectory() ? !ignored.has(child.name) : isSource(child.name)) visit(childPath);
      }
    } else {
      if (!isSource(path)) throw Error(`unsupported input ${path}`);
      files.add(relative(process.cwd(), resolve(path)).split(sep).join('/'));
    }
  }
  for (const input of inputs.length ? inputs : ['.']) visit(input);
  return [...files].sort();
}

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}-${randomUUID()}.tmp`);
  writeFileSync(tmp, text, { flag: 'wx' });
  renameSync(tmp, path);
}

export function archive(directory: string) {
  const artifacts: Record<string, string> = Object.create(null);
  function artifact(name: string, contents: string): string {
    const sha256 = digest(contents);
    const filename = basename(name).replace(/[^a-zA-Z0-9_.-]/g, '_');
    if (!filename || filename === '.' || filename === '..') throw Error(`invalid artifact name ${name}`);
    const ref = `artifacts/${sha256}/${filename}`;
    if (!artifacts[ref]) atomicWrite(join(directory, ref), contents);
    artifacts[ref] = sha256;
    return ref;
  }
  function save(report: Report): string {
    const text = JSON.stringify(report, null, 2) + '\n';
    const history = `report-${digest(text)}.json`;
    atomicWrite(join(directory, history), text);
    atomicWrite(join(directory, 'report.json'), text);
    return history;
  }
  return { artifact, artifacts, save };
}

export interface Report {
  schema_version: 1;
  test_mode?: 'all' | 'examples' | 'finite' | 'symbolic';
  version: string;
  config: Config;
  sources: Record<string, { sha256: string; artifact: string }>;
  ir_artifact: string;
  artifacts: Record<string, string>;
  evidence: Evidence[];
  diagnostics: SourceIR['diagnostics'];
  tool_versions: Record<string, string>;
}

export function openReport(path: string): Report {
  const data = JSON.parse(readFileSync(path, 'utf8')) as Report;
  if (data.schema_version !== 1 || !Array.isArray(data.evidence)) throw Error('unsupported report schema');
  for (const row of data.evidence) {
    const storedStatus: string = row.policy_result;
    if (storedStatus === 'assumed') row.policy_result = 'unsafe';
  }
  return data;
}

export function render(report: Report, detail: boolean, query?: string): string {
  const rows = report.evidence.filter(
    (e) => !query || e.claim_id === query || e.symbol === query || e.symbol.endsWith(`::${query}`),
  );
  if (query && !rows.length) throw Error(`no evidence matching ${query}`);
  const byId = query && detail ? new Map(report.evidence.map((e) => [e.claim_id, e])) : undefined;
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.policy_result, 1 + (totals.get(row.policy_result) ?? 0));
  const lines = [
    `veryveri ${report.version} | ${Object.keys(report.sources).length} source(s), ${rows.length} evidence record(s)`,
    [...totals].map(([status, count]) => `${status} ${count}`).join('  '),
  ];
  if (!query)
    for (const diag of report.diagnostics) lines.push(`${diag.loc.file}:${diag.loc.line}  ${diag.message}`);
  for (const e of rows) {
    const risks = e.risk_paths ?? [];
    if (!detail && !risks.length && (e.policy_result === 'satisfied' || e.policy_result === 'accepted_with_downgrade')) continue;
    const missingLevel = e.policy_result === 'unsafe' ? 'none' : 'unknown';
    lines.push(
      `${e.source_origin.file}:${e.source_origin.line}:${e.source_origin.column}  ${e.symbol}  ${e.policy_result}  ${e.predicate}`,
      `  ${e.claim_id}  target=${e.target_level} effective=${e.effective_level ?? missingLevel}  ${e.stop_reason}`,
    );
    if (e.counterexample != null) lines.push(`  counterexample ${JSON.stringify(e.counterexample)}`);
    for (const { claims, trusted_scope: s } of risks) {
      lines.push(`  unsafe ${claims.join(' -> ')} -> ${s.symbol} (${s.audit_status}) at ${s.loc.file}:${s.loc.line}:${s.loc.column}`);
      if (detail) lines.push(`    ${s.reason}`, `    ${s.contract.split('\n').join('\n    ')}`, `    audit digest ${s.digest}`);
    }
    if (detail) {
      lines.push(
        `  ${e.judgment} | ${e.observation_events.join(', ')} | ${e.path_condition}`,
        `  scope ${e.scope} | bounds ${JSON.stringify(e.bounds)}`,
      );
      for (const s of [...e.assumptions, ...e.coverage_gaps, ...(e.policy_reasons ?? [])]) lines.push(`  ${s}`);
      lines.push(
        `  own=${e.own_level ?? missingLevel} complete=${e.completion} budget=${e.max_downgrade ?? report.config.maxDowngrade} | ${e.applicability}`,
      );
      for (const frame of e.coverage_trace ?? [])
        lines.push(`  blocked in ${frame.symbol} at ${frame.loc.file}:${frame.loc.line}  ${frame.reason}`);
      if (byId && e.dependencies.length) {
        const seen = new Set([e.claim_id]);
        const pending = e.dependencies.map((id) => ({ id, depth: 1 })).reverse();
        while (pending.length) {
          const { id, depth } = pending.pop()!;
          const dep = byId.get(id);
          const indent = '  '.repeat(depth);
          if (!dep) {
            lines.push(`${indent}missing dependency ${id}`);
            continue;
          }
          const origin = dep.source_origin;
          lines.push(
            `${indent}depends on ${dep.symbol}  ${dep.predicate}  [${dep.effective_level ?? (dep.policy_result === 'unsafe' ? 'no level' : 'unknown')}, ${dep.policy_result}]  ${origin.file}:${origin.line}  ${id}`,
          );
          if (seen.has(id)) continue;
          seen.add(id);
          for (const reason of [...dep.coverage_gaps, ...(dep.policy_reasons ?? [])])
            lines.push(`${indent}  ${reason}`);
          for (const child of [...dep.dependencies].reverse()) pending.push({ id: child, depth: depth + 1 });
        }
      } else if (e.dependencies.length) lines.push(`  dependencies ${e.dependencies.join(', ')}`);
      if (e.explored_states_or_depth != null)
        lines.push(`  exploration ${JSON.stringify(e.explored_states_or_depth)}`);
      const source = report.sources[e.source_origin.file];
      if (source) lines.push(`  source ${source.artifact}:${e.source_origin.line}`);
      if (e.backend_artifact) lines.push(`  artifact ${e.backend_artifact}`);
      if (e.backend_result_artifact) lines.push(`  checker result ${e.backend_result_artifact}`);
    }
  }
  return lines.filter(Boolean).join('\n');
}
