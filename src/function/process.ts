import type { Type } from '../ir.js';
import { type Terms, type Value } from './values.js';

interface Outcome {
  condition: string;
  name: string;
  value: Value;
  rejection?: boolean;
}

/** Model only observations of a UTF-8 spawnSync result. No process is launched. */
export function processOutcomes(terms: Terms, args: Value[]): Outcome[] | string {
  const [file, argv, options] = args;
  if (
    args.length !== 3 ||
    file.sort !== 'String' ||
    !argv.items?.every((item) => item.sort === 'String') ||
    !options.plain ||
    options.fields?.encoding?.constant !== 'utf8'
  )
    return 'spawnSync requires a string command, a known string argument list and plain UTF-8 options';
  const fields = options.fields!;
  const allowed: Record<string, string> = {
    encoding: 'String',
    input: 'String',
    cwd: 'String',
    timeout: 'Float64',
    maxBuffer: 'Float64',
    killSignal: 'String',
  };
  if (Object.entries(fields).some(([key, v]) => !Object.hasOwn(allowed, key) || allowed[key] !== v.sort))
    return 'Unsupported spawnSync options or stdio configuration';
  const missing: Value = { type: { kind: 'Undefined' }, deps: [] };
  const nullable = (type: Type, name: string) =>
    terms.fresh({ kind: 'Option', items: [type], absent: ['Null', 'Undefined'] }, name);
  const text: Type = { kind: 'String' };
  const output = { stdout: nullable(text, 'stdout'), stderr: nullable(text, 'stderr') };
  const record = (fields: Record<string, Value>): Value => ({
    fields,
    type: {
      kind: 'Record',
      mutable: true,
      fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.type!])),
    },
    deps: [],
  });
  const errno = record({
    code: terms.fresh(text, 'process_error_code'),
    message: terms.fresh(text, 'process_error_message'),
  });
  const absent: Value = { type: { kind: 'Null' }, deps: [] };
  const status = terms.fresh({ kind: 'Int' }, 'exit_code');
  const number: Value = {
    sort: 'Float64',
    term: `((_ to_fp 11 53) RNE (to_real ${status.term}))`,
    type: { kind: 'Float64' },
    deps: [],
  };
  const tag = terms.fresh({ kind: 'Int' }, 'process_outcome').term!;
  terms.domain.push(`(and (<= 0 ${tag}) (<= ${tag} 3))`);
  return [
    {
      name: 'exit',
      condition: `(= ${tag} 0)`,
      value: record({ ...output, error: missing, status: number, signal: absent }),
    },
    {
      name: 'signal',
      condition: `(= ${tag} 1)`,
      value: record({ ...output, error: missing, status: absent, signal: terms.fresh(text, 'signal') }),
    },
    {
      name: 'system error',
      condition: `(= ${tag} 2)`,
      value: record({
        ...output,
        error: errno,
        status: nullable({ kind: 'Float64' }, 'error_status'),
        signal: nullable(text, 'error_signal'),
      }),
    },
    { name: 'throw', condition: `(= ${tag} 3)`, value: missing, rejection: true },
  ];
}
