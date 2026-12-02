import type { Loc } from '../ir.js';
import { depend, gap, integer, scalar } from './scalars.js';
import { pythonRuntime } from './python-runtime.js';
import type { Hooks, Value } from './values.js';

const parsePythonInteger = `import json,sys
try:
    print(json.dumps(str(int(json.load(sys.stdin)))))
except ValueError:
    print('null')`;

export function toInteger(input: Value, hooks: Hooks, loc: Loc): Value {
  const python = hooks.language === 'python';
  if (input.gap || input.sort === 'Int') return input;
  const raise = (reason: string) => {
    hooks.onRaise?.(reason, hooks.when ?? [], loc);
    return gap('Integer conversion raises ' + reason, [input]);
  };
  if (input.sort === 'Bool') return scalar('Int', `(ite ${input.term} 1 0)`, [input]);
  if (input.sort === 'Float64') {
    if (input.integerLength) return depend(input.integerLength, [input]);
    if (typeof input.constant === 'number') {
      if (!Number.isFinite(input.constant)) return raise(python ? (Number.isNaN(input.constant) ? 'ValueError' : 'OverflowError') : 'RangeError');
      if (!python && !Number.isInteger(input.constant)) return raise('RangeError');
      return depend(integer(BigInt(Math.trunc(input.constant)).toString()), [input]);
    }
    if (!hooks.onRaise) return gap('Floating-point integer conversion needs its exception paths', [input]);
    const x = input.term!;
    const rounded = `(fp.roundToIntegral RTZ ${x})`;
    const on = (why: string, condition: string) => hooks.onRaise!(why, [...(hooks.when ?? []), condition], loc);
    if (python) {
      on('ValueError', `(fp.isNaN ${x})`);
      on('OverflowError', `(fp.isInfinite ${x})`);
    } else on('RangeError', `(not (and (not (fp.isInfinite ${x})) (fp.eq ${x} ${rounded})))`);
    return scalar('Int', `(to_int (fp.to_real ${python ? rounded : x}))`, [input]);
  }
  if (input.sort === 'String') {
    if (typeof input.constant === 'string' && input.constant.length <= 640) {
      if (/^[+-]?[0-9]+$/.test(input.constant)) return depend(integer(input.constant), [input]);
      if (python) {
        const parsed = pythonRuntime<string | null>(parsePythonInteger, input.constant);
        if (parsed === undefined) return gap('Python integer parser unavailable', [input]);
        if (parsed === null) return raise('ValueError');
        return depend(integer(parsed), [input]);
      }
      try {
        return depend(integer(BigInt(input.constant).toString()), [input]);
      } catch {
        return raise('SyntaxError');
      }
    }
    if (!hooks.onGap) return gap('Integer text needs a decimal spelling', [input]);
    const x = input.term!;
    const signed = `(or (str.prefixof "-" ${x}) (str.prefixof "+" ${x}))`;
    const digits = `(ite ${signed} (str.substr ${x} 1 (str.len ${x})) ${x})`;
    const magnitude = `(str.to_int ${digits})`;
    const decimal = `(>= ${magnitude} 0)`;
    const supported = python ? `(and ${decimal} (<= (str.len ${digits}) 640))` : decimal;
    hooks.onGap('Integer text outside the modeled decimal spelling or configured digit limit',
      [...(hooks.when ?? []), `(not ${supported})`], loc);
    return scalar('Int', `(ite (str.prefixof "-" ${x}) (- ${magnitude}) ${magnitude})`, [input]);
  }
  if (['Null', 'Undefined'].includes(input.type?.kind ?? '') || input.type?.kind === 'RuntimeTag' && input.type.tag === 'symbol')
    return raise('TypeError');
  return gap('Integer conversion may invoke a user-defined method', [input]);
}
