import { v } from 'veryveri';
import { finalizeEvidence } from '../../../src/evidence/compose.js';
import type { Config, Evidence } from '../../../src/ir.js';

v.property('finalizer preserves claim order', (rows: Evidence[], config: Config) => {
  const ids = rows.map(row => row.claim_id);
  const result = finalizeEvidence(rows, config);
  v.ensure(result.length === ids.length && result.every((row, i) => row.claim_id === ids[i]));
});

v.property('finalizer takes the weakest available grade', (rows: Evidence[], config: Config) => {
  const result = finalizeEvidence(rows, config);
  v.ensure(result.every(row => {
    if (row.effective_level === null) return true;
    const children = result.filter(child => row.dependencies.includes(child.claim_id));
    const levels = [row.own_level, ...children.map(child => child.effective_level)];
    if (levels.includes('runtime_checked')) return row.effective_level === 'runtime_checked';
    if (levels.includes('bounded_proved')) return row.effective_level === 'bounded_proved';
    return levels.includes('proved') && row.effective_level === 'proved';
  }));
});

v.property('finalizer gives violations precedence', (rows: Evidence[], config: Config) => {
  const violated = rows.filter(row => row.counterexample !== null || row.policy_result === 'violated').map(row => row.claim_id);
  const result = finalizeEvidence(rows, config);
  v.ensure(violated.every(id => result.some(row => row.claim_id === id && row.policy_result === 'violated' && row.effective_level === null)));
});

function retainsPaths(parent: Evidence, child: Evidence): boolean {
  return (child.risk_paths ?? []).every(path => (parent.risk_paths ?? []).some(inherited =>
    inherited.trusted_scope.digest === path.trusted_scope.digest &&
    inherited.claims.length === path.claims.length + 1 &&
    inherited.claims[0] === parent.claim_id &&
    path.claims.every((claim, i) => inherited.claims[i + 1] === claim)));
}

v.property('finalizer retains inherited trust paths', (rows: Evidence[], config: Config) => {
  const result = finalizeEvidence(rows, config);
  v.ensure(result.every(parent => parent.effective_level === null || parent.dependencies.every(id =>
    result.some(child => child.claim_id === id && retainsPaths(parent, child)))));
});
