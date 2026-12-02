import { depend, dependencies, floating, gap, integer, literal, scalar } from './scalars.js';
import type { Expr, Loc } from '../ir.js';
import type { Hooks, Value } from './values.js';
import type { Fn } from '../ir.js';
import { pythonRuntime } from './python-runtime.js';

export function encodeText(
  text: string,
  encoding: string,
  errors: string,
  language: Fn['language'],
): Uint8Array | 'UnicodeEncodeError' | undefined {
  if (!['strict', 'surrogatepass'].includes(errors)) return;
  const normalized = encoding.toLowerCase();
  const utf8 = normalized === 'utf8' || normalized === 'utf-8';
  const utf16 =
    language === 'python'
      ? normalized === 'utf-16-le' || normalized === 'utf_16_le'
      : normalized === 'utf16le' || normalized === 'utf-16le';
  if (!utf8 && !utf16) return;
  if (language === 'python' && /[\uD800-\uDFFF]/u.test(text)) {
    if (errors === 'strict') return 'UnicodeEncodeError';
    if (utf8) {
      // Node replaces lone surrogates in UTF-8. CPython surrogatepass preserves them.
      const bytes: number[] = [];
      for (const char of text) {
        const code = char.codePointAt(0)!;
        if (code >= 0xd800 && code <= 0xdfff)
          bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
        else bytes.push(...Buffer.from(char));
      }
      return Uint8Array.from(bytes);
    }
  }
  return Buffer.from(text, utf8 ? 'utf8' : 'utf16le');
}

// CPython and ECMAScript select different exponents and spell integral floats differently.
const floatWorker =
  'import json,struct,sys\nn=struct.unpack(">d",bytes.fromhex(json.load(sys.stdin)))[0]\nprint(json.dumps(json.dumps(n)))';
const floatCache = new Map<string, string>();
export function pythonFloatJson(value: number): string | undefined {
  const data = Buffer.alloc(8);
  data.writeDoubleBE(value);
  const key = data.toString('hex');
  const cached = floatCache.get(key);
  if (cached !== undefined) return cached;
  const text = pythonRuntime<string>(floatWorker, key);
  if (text !== undefined) {
    if (floatCache.size >= 256) floatCache.clear();
    floatCache.set(key, text);
  }
  return text;
}

export function quotedJson(text: string, language: Fn['language']): string {
  const json = JSON.stringify(text);
  if (language === 'typescript') return json;
  return json.replace(/[\x7f-\uffff]/g, (unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function stringValue(v: Value, python: boolean, hooks: Hooks, loc: Loc): Value {
  if (v.gap || v.sort === 'String') return v;
  const integerString = (n: string) =>
    `(ite (< ${n} 0) (str.++ "-" (str.from_int (- ${n}))) (str.from_int ${n}))`;
  if (v.sort === 'Int' && v.term) {
    // CPython limits decimal conversion of enormous integers; this model only certifies the common domain.
    if (python && !/^(?:\d+|\(- \d+\))$/.test(v.term)) {
      if (!hooks.onGap) return gap('Python integer string conversion needs a digit bound', [v]);
      const bound = '1' + '0'.repeat(640);
      hooks.onGap(
        'Python integer string conversion may exceed the configured digit limit',
        [...(hooks.when ?? []), `(not (< (- ${bound}) ${v.term} ${bound}))`],
        loc,
      );
    } else if (python && v.term.replace(/\D/g, '').length > 640)
      return gap('Python integer string conversion needs a digit bound', [v]);
    return scalar('String', integerString(v.term), [v]);
  }
  if (v.sort === 'Bool')
    return scalar('String', `(ite ${v.term} "${python ? 'True' : 'true'}" "${python ? 'False' : 'false'}")`, [
      v,
    ]);
  if (v.type?.kind === 'Null') return depend(literal(python ? 'None' : 'null'), [v]);
  if (v.type?.kind === 'Undefined' && !python) return depend(literal('undefined'), [v]);
  if (!python && v.sort === 'Float64') {
    if (typeof v.constant === 'number') return depend(literal(String(v.constant)), [v]);
    if (v.integerLength?.term) return scalar('String', integerString(v.integerLength.term), [v]);
    if (hooks.onGap) {
      const n = v.term!;
      const safe = `(and (fp.leq (fp.abs ${n}) ${floating(Number.MAX_SAFE_INTEGER).term}) (fp.eq ${n} (fp.roundToIntegral RTZ ${n})))`;
      hooks.onGap(
        'Non-integral or large Float64 requires shortest decimal formatting',
        [...(hooks.when ?? []), `(not (or (fp.isNaN ${n}) (fp.isInfinite ${n}) ${safe}))`],
        loc,
      );
      return scalar(
        'String',
        `(ite (fp.isNaN ${n}) "NaN" (ite (fp.isInfinite ${n}) (ite (fp.isNegative ${n}) "-Infinity" "Infinity") ${integerString(`(to_int (fp.to_real ${n}))`)}))`,
        [v],
      );
    }
  }
  if (v.alternatives) {
    const cases = v.alternatives.map(({ condition, value }) => ({
      condition,
      text: stringValue(value, python, { ...hooks, when: [...(hooks.when ?? []), condition] }, loc),
    }));
    const failed = cases.find((c) => !c.text.term);
    if (failed) return failed.text;
    return scalar(
      'String',
      cases
        .slice(0, -1)
        .reduceRight((tail, c) => `(ite ${c.condition} ${c.text.term} ${tail})`, cases.at(-1)!.text.term!),
      [v, ...cases.map((c) => c.text)],
    );
  }
  return gap('String conversion requires a modeled primitive value', [v]);
}

function jsonText(
  value: Value,
  hooks: Hooks,
  loc: Loc,
  sortKeys: boolean,
  itemSeparator: string,
  keySeparator: string,
): Value {
  if (value.gap) return value;
  const python = hooks.language === 'python';
  if (value.type?.kind === 'Null') return depend(literal('null'), [value]);
  if (value.type?.kind === 'Undefined' && !python) return value;
  if (value.sort === 'Bool') {
    if (value.term === 'true' || value.term === 'false') return depend(literal(value.term), [value]);
    return stringValue(value, false, hooks, loc);
  }
  if (value.sort === 'Int') {
    if (!python) {
      hooks.onRaise?.('TypeError', hooks.when ?? [], loc);
      return gap('JSON serialization of a bigint raises TypeError', [value]);
    }
    if (/^(?:\d+|\(- \d+\))$/.test(value.term!) && value.term!.length <= 640)
      return depend(literal(value.term!.replace(/^\(- (\d+)\)$/, '-$1')), [value]);
    return stringValue(value, true, hooks, loc);
  }
  if (value.sort === 'Float64') {
    if (typeof value.constant === 'number') {
      const text = python ? pythonFloatJson(value.constant) : JSON.stringify(value.constant);
      return text === undefined
        ? gap('Floating-point JSON formatting unavailable', [value])
        : depend(literal(text), [value]);
    }
    if (python) return gap('Symbolic Python float requires shortest decimal formatting', [value]);
    const text = stringValue(value, false, hooks, loc);
    return text.term
      ? scalar(
          'String',
          `(ite (or (fp.isNaN ${value.term}) (fp.isInfinite ${value.term})) "null" ${text.term})`,
          [value],
        )
      : text;
  }
  if (value.sort === 'String') {
    if (typeof value.constant === 'string')
      return depend(literal(quotedJson(value.constant, hooks.language)), [value]);
    // str.replace_all has a literal replacement. Escape backslashes first to avoid re-escaping generated text.
    const codes = [92, 34, ...Array.from({ length: 32 }, (_, i) => i)];
    const supported = python
      ? '(re.range "\\u{0}" "\\u{7e}")'
      : '(re.union (re.range "\\u{0}" "\\u{d7ff}") (re.range "\\u{e000}" "\\u{ffff}") (re.++ (re.range "\\u{d800}" "\\u{dbff}") (re.range "\\u{dc00}" "\\u{dfff}")))';
    const reason = python
      ? 'Symbolic non-ASCII JSON escape'
      : 'Symbolic JSON escape of an unpaired surrogate';
    if (!hooks.onGap) return gap(reason, [value]);
    hooks.onGap(reason, [...(hooks.when ?? []), `(not (str.in_re ${value.term} (re.* ${supported})))`], loc);
    let term = value.term!;
    for (const code of codes) {
      const char = String.fromCharCode(code);
      const escaped = JSON.stringify(char).slice(1, -1);
      term = `(str.replace_all ${term} ${literal(char).term} ${literal(escaped).term})`;
    }
    const quote = literal('"').term;
    return scalar('String', `(str.++ ${quote} ${term} ${quote})`, [value]);
  }
  const array = value.items;
  let entries: [string, Value][] | undefined;
  if (!python && value.plain && value.fields) entries = Object.entries(value.fields);
  if (python && value.type?.kind === 'Map' && value.entries) {
    const fields = new Map<string, Value>();
    for (const entry of value.entries) {
      if (typeof entry.key.constant !== 'string')
        return gap('JSON dictionary needs known string keys', [value]);
      if (entry.deleted) fields.delete(entry.key.constant);
      else fields.set(entry.key.constant, entry.value);
    }
    entries = [...fields];
    if (sortKeys) entries.sort(([a], [b]) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    if (sortKeys && entries.some(([key]) => /[\ud800-\udfff]/u.test(key)))
      return gap('Ordering of surrogate dictionary keys needs Python code points', [value]);
  }
  if (!array && !entries) return gap('JSON serialization needs modeled values and property access', [value]);
  const parts: Value[] = [literal(array ? '[' : '{')];
  const child = (v: Value) => jsonText(v, hooks, loc, sortKeys, itemSeparator, keySeparator);
  if (array) {
    array.forEach((item, i) => {
      if (i) parts.push(literal(itemSeparator));
      parts.push(!python && item.type?.kind === 'Undefined' ? literal('null') : child(item));
    });
  } else {
    for (const [name, member] of entries!) {
      if (!python && member.type?.kind === 'Undefined') continue;
      if (parts.length > 1) parts.push(literal(itemSeparator));
      parts.push(literal(quotedJson(name, hooks.language) + keySeparator), child(member));
    }
  }
  parts.push(literal(array ? ']' : '}'));
  const failed = parts.find((v) => !v.term);
  if (failed) return failed;
  if (parts.every((v) => typeof v.constant === 'string'))
    return depend(literal(parts.map((v) => v.constant).join('')), [value, ...parts]);
  return scalar('String', `(str.++ ${parts.map((v) => v.term).join(' ')})`, [value, ...parts]);
}

export function serializeJson(expr: Expr, values: Value[], hooks: Hooks): Value {
  const [input, ...options] = values;
  const settings = new Map(expr.argNames?.map((name, i) => [name, options[i]]));
  const sort = settings.get('sort_keys');
  const separators = settings.get('separators');
  if (sort && (sort.sort !== 'Bool' || !['true', 'false'].includes(sort.term!)))
    return gap('JSON key ordering needs a concrete boolean', [input, ...options]);
  const python = hooks.language === 'python';
  let itemSeparator = python ? ', ' : ',',
    keySeparator = python ? ': ' : ':';
  if (separators) {
    const pair = separators.items;
    if (pair?.length !== 2 || typeof pair[0].constant !== 'string' || typeof pair[1].constant !== 'string')
      return gap('JSON separators need two concrete strings', [input, ...options]);
    itemSeparator = pair[0].constant;
    keySeparator = pair[1].constant;
  }
  return depend(
    jsonText(input, hooks, expr.loc, sort?.term === 'true', itemSeparator, keySeparator),
    options,
  );
}

export function encodedValue(expr: Expr, values: Value[], hooks: Hooks): Value {
  const [text, codec, handler] = values;
  const failed = values.find((v) => v.gap);
  if (failed) return failed;
  const encoding = codec ? codec.constant : 'utf-8';
  const errors = handler ? handler.constant : 'strict';
  if (text.sort !== 'String' || typeof encoding !== 'string' || typeof errors !== 'string')
    return gap('Text encoding needs a string and known codec and error handler', values);
  if (typeof text.constant === 'string') {
    const bytes = encodeText(text.constant, encoding, errors, hooks.language);
    if (bytes === 'UnicodeEncodeError') {
      hooks.onRaise?.(bytes, hooks.when ?? [], expr.loc);
      return gap(bytes, values);
    }
    if (bytes) return { bytes, bytesLength: integer(String(bytes.length)), deps: dependencies(values) };
  } else {
    const python = hooks.language === 'python';
    const utf16 = python ? ['utf-16-le', 'utf_16_le'] : ['utf16le', 'utf-16le'];
    const utf8 = ['utf8', 'utf-8'].includes(encoding.toLowerCase());
    if ((utf16.includes(encoding.toLowerCase()) || utf8) && ['strict', 'surrogatepass'].includes(errors)) {
      const units = `(str.len ${text.term})`;
      if (utf8 || (python && errors === 'strict')) {
        // Beyond ASCII UTF-8 width varies. A symbolic surrogate pair can represent
        // one Python scalar or two surrogate code points, which strict mode rejects.
        const alphabet = utf8
          ? '(re.range "\\u{0}" "\\u{7f}")'
          : '(re.union (re.range "\\u{0}" "\\u{d7ff}") (re.range "\\u{e000}" "\\u{ffff}"))';
        const reason = utf8
          ? 'Non-ASCII symbolic UTF-8 byte length'
          : 'Symbolic strict encoding needs the Python surrogate boundaries';
        if (!hooks.onGap) return gap(reason, values);
        hooks.onGap(
          reason,
          [...(hooks.when ?? []), `(not (str.in_re ${text.term} (re.* ${alphabet})))`],
          expr.loc,
        );
      }
      return {
        bytesLength: scalar('Int', utf8 ? units : `(* 2 ${units})`, values),
        deps: dependencies(values),
      };
    }
  }
  return gap('Unsupported text codec or error handler', values);
}
