import type { Expr, Fn, SourceIR, Stmt } from '../ir.js';

// A private constant record with only scalar own fields cannot be mutated through
// a scalar read. Other module bindings can change independently of function inputs.
export function resolveModuleBindings(ir: SourceIR): void {
  function expression(e: Expr, receiver = false) {
    if (e.op === 'moduleRef') {
      const key = String(e.value);
      const binding = ir.moduleBindings && Object.hasOwn(ir.moduleBindings, key) ? ir.moduleBindings[key] : undefined;
      const initializer = binding?.initializer ?? (ir.globals && Object.hasOwn(ir.globals, key) ? ir.globals[key] : undefined);
      if (receiver && !binding?.uses.includes('other') && initializer && ['record', 'dict'].includes(initializer.op) &&
          initializer.args.every(a => a.op === 'fieldInit' && ['int','float','str','bool','null'].includes(a.args[0]?.op))) {
        e.op = binding && !binding.exported ? 'constantTable' : 'moduleTable';
        e.args = [initializer];
      } else e.op = 'var';
      return;
    }
    e.args.forEach((arg, i) => expression(arg, i === 0 && ['field','index','optionalField'].includes(e.op)));
  }
  function statement(s: Stmt) {
    if (s.expr) expression(s.expr);
    for (const branch of [s.body, s.otherwise, s.final, ...(s.handlers ?? []).map(h => h.body)])
      branch?.forEach(statement);
  }
  function fn(f: Fn) {
    f.body.forEach(statement);
    f.clauses.forEach(c => expression(c.expr));
    f.nested?.forEach(fn);
  }
  ir.functions.forEach(fn);
}
