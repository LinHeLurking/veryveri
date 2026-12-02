import type { Loc } from '../ir.js';
import { depend, floating, gap, scalar } from './scalars.js';
import type { Hooks, Value } from './values.js';
import { pythonRuntime } from './python-runtime.js';

// Exchange the IEEE bits so negative zero, infinities and NaNs survive JSON.
const parsePythonFloat = `import json,struct,sys
try:
    print(json.dumps(struct.pack('>d', float(json.load(sys.stdin))).hex()))
except ValueError:
    print('null')`;

export function toFloat(input: Value, hooks: Hooks, loc: Loc): Value {
  if (input.gap || input.sort === 'Float64') return input;
  const python = hooks.language === 'python';
  const result = (n: number) => depend(floating(n), [input]);
  const exit = (reason: string, error = false) => {
    const record = error ? hooks.onRaise : hooks.onGap;
    if (!record) return gap(reason, [input]);
    record(reason, hooks.when ?? [], loc);
    // evaluationPaths removes the exit before consuming this value. Other
    // alternatives of an optional input can still produce a normal result.
    return result(NaN);
  };
  if (input.sort === 'Bool') return scalar('Float64',
    `(ite ${input.term} ${floating(1).term} ${floating(0).term})`, [input]);
  if (input.sort === 'Int') {
    const term = input.term!;
    const digits = /^(?:([0-9]+)|\(- ([0-9]+)\))$/.exec(term);
    if (digits) {
      const n = Number(digits[1] ?? '-' + digits[2]);
      return python && !Number.isFinite(n) ? exit('OverflowError', true) : result(n);
    }
    const converted = `((_ to_fp 11 53) RNE (to_real ${term}))`;
    if (python) {
      if (!hooks.onRaise) return gap('Python float conversion needs its integer overflow path', [input]);
      hooks.onRaise('OverflowError', [...(hooks.when ?? []), `(fp.isInfinite ${converted})`], loc);
    }
    return { ...scalar('Float64', converted, [input]), roundedInteger: input };
  }
  if (input.sort === 'String') {
    if (typeof input.constant === 'string' && (!python || input.constant.length <= 4096)) {
      if (!python) return result(Number(input.constant));
      const bits = pythonRuntime<string | null>(parsePythonFloat, input.constant);
      if (bits === undefined) return exit('Python floating-point parser unavailable');
      return bits === null ? exit('ValueError', true) : result(Buffer.from(bits, 'hex').readDoubleBE());
    }
    if (!hooks.onGap) return gap('Floating-point text needs a supported spelling', [input]);
    const x = input.term!;
    const negative = `(str.prefixof "-" ${x})`;
    const signed = `(or ${negative} (str.prefixof "+" ${x}))`;
    const digits = `(ite ${signed} (str.substr ${x} 1 (str.len ${x})) ${x})`;
    const magnitude = `(str.to_int ${digits})`;
    const empty = `(= ${x} "")`;
    const decimal = `(>= ${magnitude} 0)`;
    hooks.onGap('Symbolic floating-point text outside the signed decimal integer spelling',
      [...(hooks.when ?? []), `(not (or ${empty} ${decimal}))`], loc);
    if (python) {
      if (!hooks.onRaise) return gap('Python float conversion needs its invalid text path', [input]);
      hooks.onRaise('ValueError', [...(hooks.when ?? []), empty], loc);
    }
    const fp = `((_ to_fp 11 53) RNE (to_real ${magnitude}))`;
    // Negating the rounded magnitude also preserves the sign of '-0'.
    const roundedInteger = scalar('Int', `(ite ${empty} 0 (ite ${negative} (- ${magnitude}) ${magnitude}))`, [input]);
    return { ...scalar('Float64', `(ite ${empty} ${floating(0).term} (ite ${negative} (fp.neg ${fp}) ${fp}))`, [input]), roundedInteger };
  }
  if (input.type?.kind === 'Null' || input.type?.kind === 'Undefined')
    return python ? exit('TypeError', true) : result(input.type.kind === 'Null' ? 0 : NaN);
  if (input.type?.kind === 'RuntimeTag' && input.type.tag === 'symbol') return exit('TypeError', true);
  return exit('Floating-point conversion may invoke a user-defined method');
}
