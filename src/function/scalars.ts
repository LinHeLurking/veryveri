import type { Sort, Value } from './values.js';

export function dependencies(values: Value[]): string[] {
  return [...new Set(values.flatMap((value) => value.deps))];
}

export function depend(value: Value, sources: Value[]): Value {
  if (!sources.some((source) => source.deps.length)) return value;
  return { ...value, deps: dependencies([value, ...sources]) };
}

export function gap(message: string, sources: Value[] = []): Value {
  return { gap: message, deps: dependencies(sources) };
}

export function scalar(sort: Sort, term: string, sources: Value[] = []): Value {
  return { term, sort, type: { kind: sort }, deps: dependencies(sources) };
}

export function floating(n: number): Value {
  const bytes = new DataView(new ArrayBuffer(8));
  bytes.setFloat64(0, n);
  return {
    ...scalar('Float64', `((_ to_fp 11 53) #x${bytes.getBigUint64(0).toString(16).padStart(16, '0')})`),
    constant: n,
  };
}

export function integer(text: string): Value {
  if (!/^[+-]?\d+$/.test(text)) return gap('Invalid integer literal');
  const digits = text.replace(/^[+-]/, '').replace(/^0+(?=\d)/, '');
  return scalar('Int', text.startsWith('-') && digits !== '0' ? `(- ${digits})` : digits);
}

export function literal(value: string | number | boolean): Value {
  if (typeof value === 'boolean') return scalar('Bool', String(value));
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? integer(String(value)) : gap('Inexact numeric literal');
  }
  let text = '"';
  for (const character of value.split('')) {
    const code = character.codePointAt(0)!;
    if (character === '"') text += '""';
    else if (character === '\\' || code < 32 || code > 126) text += `\\u{${code.toString(16)}}`;
    else text += character;
  }
  return { ...scalar('String', `${text}"`), constant: value };
}
