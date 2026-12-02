import type { Stmt } from './ir.js';

// Reuse the ordinary conditional evaluator for labels and guards. Each winning arm
// starts in source order, even when default appears before a later matching label.
export function selectionBranches(stmt: Stmt): Stmt[] {
  const arms = stmt.body ?? [];
  const fallthrough = stmt.selection === 'fallthrough';
  const bodies: Stmt[][] = [];
  let following: Stmt[] = [];
  for (let i = arms.length - 1; i >= 0; i--) {
    const own = arms[i].body ?? [];
    const ends = own.some(s => ['break', 'continue', 'return', 'raise'].includes(s.kind));
    bodies[i] = fallthrough && !ends && following.length ? [...own, ...following] : own;
    following = bodies[i];
  }
  const fallback = arms.findIndex(arm => !arm.expr);
  let next = bodies[fallback] ?? [];
  for (let i = arms.length - 1; i >= 0; i--) {
    const arm = arms[i];
    if (arm.expr) next = [{ kind: 'if', expr: arm.expr, loc: arm.loc, body: bodies[i], otherwise: next }];
  }
  return next;
}
