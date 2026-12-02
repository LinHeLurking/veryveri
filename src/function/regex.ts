import type { RegexSpec } from '../ir.js';
import { pythonRuntime } from './python-runtime.js';

type Part = string | null | Part[];
type Answer = { value: string | boolean | null | Part[]; match?: boolean } | { error: string };

// Keep both engines inside a small grammar and input budget. There are no
// backreferences, lookarounds, counted repeats, or repeated groups.
function bounded(pattern: string): boolean {
  if (pattern.length > 128) return false;
  let groupDepth = 0,
    repeats = 0,
    branches = 0,
    atom = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      if (!pattern[++i] || /[0-9kpPXNuU]/.test(pattern[i])) return false;
      atom = !'bBAZz'.includes(pattern[i]);
    } else if (c === '[') {
      while (++i < pattern.length && pattern[i] !== ']') if (pattern[i] === '\\') i++;
      if (i >= pattern.length) return false;
      atom = true;
    } else if (c === '(') {
      if (pattern.startsWith('?:', i + 1)) i += 2;
      else if (pattern[i + 1] === '?') return false;
      if (++groupDepth > 4) return false;
      atom = false;
    } else if (c === ')') {
      if (--groupDepth < 0) return false;
      atom = false;
    } else if ('?*+'.includes(c)) {
      const optionalGroup = c === '?' && pattern[i - 1] === ')';
      if ((!atom && !optionalGroup) || ++repeats > 3) return false;
      atom = false;
    } else if (c === '|') {
      if (++branches > 2) return false;
      atom = false;
    } else if (c === '{' || c === '}') return false;
    else atom = c !== '^' && c !== '$';
  }
  return groupDepth === 0;
}

// Expand only finite suffix patterns. Refuse a top-level alternative because a
// final dollar would only anchor its last branch. Bound the language size, not
// the length of the input under verification.
export function finiteSuffixes(pattern: string): string[] | undefined {
  if (!pattern.endsWith('$') || pattern.length > 128) return;
  const end = pattern.length - 1;
  let offset = 0;
  function alternatives(nested: boolean): string[] | undefined {
    const branches: string[] = [];
    let words = [''];
    while (offset < end && pattern[offset] !== ')') {
      if (pattern[offset] === '|') {
        if (!nested || branches.length + words.length > 64) return;
        branches.push(...words);
        offset++;
        words = [''];
        continue;
      }
      let atom: string[];
      if (pattern.startsWith('(?:', offset)) {
        offset += 3;
        const group = alternatives(true);
        if (!group || pattern[offset++] !== ')') return;
        atom = group;
      } else {
        const c = pattern[offset++];
        if (c === '\\') {
          const escaped = pattern[offset++];
          if (!escaped || !'.^${}()[]|?*+\\'.includes(escaped) || offset > end) return;
          atom = [escaped];
        } else {
          if (!/^[a-zA-Z0-9_ /-]$/.test(c)) return;
          atom = [c];
        }
      }
      if (pattern[offset] === '?') {
        offset++;
        atom = [...atom, ''];
      }
      if (words.length * atom.length + branches.length > 64) return;
      words = [...new Set(words.flatMap(prefix => atom.map(suffix => prefix + suffix)))];
    }
    return [...new Set([...branches, ...words])];
  }
  const suffixes = alternatives(false);
  return offset === end ? suffixes : undefined;
}

const pythonWorker = `import json,re,sys
spec,text,replacement=json.load(sys.stdin)
p=re.compile(spec['pattern'])
op=spec['method']
if op in ('match','search','fullmatch'):
    m=getattr(p,op)(text)
    answer={'value': [m[0], *m.groups()] if m else None,'match':True}
elif op=='sub':
    mode=spec['replacement']
    repl=(lambda m:' '*len(m[0])) if mode=='spaces' else (lambda m:chr(int(m[1],16))) if mode=='hexCodePoint' else replacement
    answer={'value':p.sub(repl,text)}
else:
    answer={'value':getattr(p,op)(text)}
print(json.dumps(answer))`;

const cache = new Map<string, Answer>();

export function matchRegex(spec: RegexSpec, text: string, replacement: string, python: boolean): Answer {
  const methods = python ? ['match','fullmatch','search','findall','split','sub'] : ['test','exec','match','split','replace'];
  if (!methods.includes(spec.method)) return { error:'Unsupported regular expression method' };
  if (
    !bounded(spec.pattern) ||
    text.length > 64 ||
    replacement.length > 64 ||
    !/^[gimsu]*$/.test(spec.flags ?? '')
  )
    return { error: 'Regular expression exceeds the bounded pattern or input model' };
  const key = JSON.stringify([python, spec, text, replacement]);
  const cached = cache.get(key);
  if (cached) return cached;
  let answer: Answer;
  if (python) {
    const result = pythonRuntime<Answer>(pythonWorker, [spec, text, replacement]);
    if (!result) return { error: 'Python regular expression raised an error or exceeded the time budget' };
    answer = result;
  } else {
    try {
      const regex = new RegExp(spec.pattern, spec.flags);
      const method = spec.method;
      if (method === 'test') answer = { value: regex.test(text) };
      else if (method === 'exec' || method === 'match') {
        const result = method === 'exec' ? regex.exec(text) : text.match(regex);
        answer = { value: result && Array.from(result, (s) => s ?? null) };
      } else if (method === 'split') answer = { value: text.split(regex).map((s) => s ?? null) };
      else if (method === 'replace') {
        const value =
          spec.replacement === 'spaces'
            ? text.replace(regex, (m) => ' '.repeat(m.length))
            : spec.replacement === 'hexCodePoint'
              ? text.replace(regex, (_, code) => String.fromCodePoint(parseInt(code, 16)))
              : text.replace(regex, replacement);
        answer = { value };
      } else return { error: 'Unsupported regular expression method' };
    } catch {
      return { error: 'JavaScript regular expression raised an error' };
    }
  }
  if (cache.size >= 512) cache.clear();
  cache.set(key, answer);
  return answer;
}
