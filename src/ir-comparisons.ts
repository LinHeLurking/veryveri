import type { Expr } from './ir.js';

// Cache the left operand before entering the first comparison. Each non-final
// right operand is both the right of one comparison and the left of the next.
export function expandComparison(chain: Expr): Expr {
  const { args, loc, operators } = chain;
  if (!operators?.length || args.length !== operators.length + 1)
    return { op:'unsupported', value:'Invalid comparison chain', args:[], loc };
  const key = (i: number) => '#comparison_' + i;
  const ref = (i: number): Expr => ({ op:'var', value:key(i), args:[], loc:args[i].loc });
  const bind = (i: number, body: Expr): Expr =>
    ({ op:'bindValue', value:key(i), args:[args[i], body], loc:args[i].loc });
  const compare = (i: number, right: Expr): Expr =>
    ({ op:operators[i], args:[ref(i), right], loc });
  const last = operators.length - 1;
  let rest = compare(last, args[last + 1]);
  for (let i = last - 1; i >= 0; i--)
    rest = bind(i + 1, { op:'and', args:[compare(i, ref(i + 1)), rest], loc });
  return bind(0, rest);
}
