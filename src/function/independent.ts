import type { Sort } from './values.js';

// All allowed operations have a fixed interpretation on the supported sorts. For example,
// SMT division by zero and fp.to_real on NaN are underspecified. Separate assignments
// using such operations need not be compatible even if their variables are disjoint.
const operators = new Set([
  '=',
  'distinct',
  'not',
  'and',
  'or',
  '=>',
  'ite',
  '<',
  '<=',
  '>',
  '>=',
  '+',
  '-',
  '*',
  'to_real',
  'str.++',
  'str.len',
  'str.in_re',
  'str.prefixof',
  'str.suffixof',
  'str.contains',
  're.*',
  're.+',
  're.range',
  're.union',
  're.++',
  'str.to_re',
  'fp.eq',
  'fp.leq',
  'fp.geq',
  'fp.lt',
  'fp.gt',
  'fp.abs',
  'fp.neg',
  'fp.isNaN',
  'fp.isInfinite',
  'fp.isZero',
  'fp.roundToIntegral',
]);
const constants = new Set(['true', 'false', 'RNE', 'RNA', 'RTN', 'RTP', 'RTZ']);
const tokens = /"(?:[^"]|"")*"|[()]|[^()\s]+/g;
interface Term {
  text: string;
  names: string[];
}
export interface Component {
  names: string[];
  sorts: Sort[];
  terms: string[];
  original: string[];
}

/** Split a conjunction over fixed SMT theories. Unsupported syntax always keeps the original solver path. */
export class IndependentConstraints {
  private readonly parsed = new Map<string, Term | null>();
  private readonly normalized = new Map<string, Component>();

  private parse(text: string): Term | null {
    const prior = this.parsed.get(text);
    if (prior !== undefined) return prior;
    const names = new Set<string>();
    let head = false,
      valid = true,
      indexed = false,
      depth = 0;
    for (const token of text.match(tokens) ?? []) {
      if (token === '(') {
        head = true;
        depth++;
        continue;
      }
      if (token === ')') {
        head = false;
        indexed = false;
        depth--;
        continue;
      }
      if (indexed) {
        // Indexed conversion from a bit pattern, or a number with a rounding mode.
        // All other indexed operators need their own totality argument.
        if (token !== 'to_fp') {
          valid = false;
          break;
        }
        indexed = false;
      } else if (head) {
        if (token === '_') indexed = true;
        else if (!operators.has(token)) {
          valid = false;
          break;
        }
      } else if (
        token[0] !== '"' &&
        !constants.has(token) &&
        !/^(?:\d+(?:\.\d+)?|#x[\da-fA-F]+|#b[01]+)$/.test(token)
      ) {
        if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(token)) {
          valid = false;
          break;
        }
        names.add(token);
      }
      head = false;
    }
    const term = valid && depth === 0 && !indexed ? { text, names: [...names] } : null;
    this.parsed.set(text, term);
    return term;
  }

  split(terms: readonly string[], declarations: Map<string, Sort>): Component[] | undefined {
    for (const name of declarations.keys())
      if (
        !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name) ||
        constants.has(name) ||
        operators.has(name) ||
        name === '_' ||
        name === 'to_fp'
      )
        return;
    const parents = new Map<string, string>();
    const root = (name: string): string => {
      let result = name;
      while (parents.has(result) && parents.get(result) !== result) result = parents.get(result)!;
      parents.set(name, result);
      return result;
    };
    const parsed: Term[] = [];
    for (const text of terms) {
      const term = this.parse(text);
      if (!term || term.names.some((n) => !declarations.has(n))) return;
      for (const name of term.names) parents.set(root(name), root(term.names[0]));
      parsed.push(term);
    }
    const groups = new Map<string, Term[]>();
    for (const term of parsed) {
      const key = term.names.length ? root(term.names[0]) : '';
      const group = groups.get(key);
      if (group) group.push(term);
      else groups.set(key, [term]);
    }
    if (groups.size < 2) return;
    return [...groups.values()].map((group) => {
      const key = group.length === 1 ? group[0].text : JSON.stringify(group.map(term => term.text));
      const cached = this.normalized.get(key);
      if (cached && cached.names.every((name,i)=>declarations.get(name)===cached.sorts[i])) return cached;
      const names = [...new Set(group.flatMap((term) => term.names))];
      const aliases = new Map(names.map((name, i) => [name, 'vv_component_' + i]));
      // Replace complete identifier tokens only. A string literal may contain a variable's spelling.
      const terms = [
        ...new Set(group.map(({ text }) => text.replace(tokens, (t) => aliases.get(t) ?? t))),
      ].sort();
      const component = { names, sorts: names.map((n) => declarations.get(n)!), terms, original:group.map(t=>t.text) };
      this.normalized.set(key,component);
      return component;
    });
  }
}


/** A satisfying assignment for a strengthened query is also one for the original.
 * Leave large or incompatible candidates to the ordinary solver strategy. */
export function stringLengthWitness(terms:readonly string[],isString:(name:string)=>boolean):string|undefined {
  for(const term of terms) {
    const match=/^\((>|>=|=) \(str\.len ([A-Za-z_][A-Za-z_0-9]*)\) (\d+)\)$/.exec(term);
    if(!match || !isString(match[2])) continue;
    const length=Number(match[3])+(match[1]==='>'?1:0);
    if(length>=64 && length<=4096) return `(assert (= ${match[2]} "${'a'.repeat(length)}"))`;
  }
}
