import type { Expr, Level, Loc, SourceIR } from '../ir.js';

export type Scalar = number | string | boolean;
export type Values = Record<string, Scalar>;
export type Event = 'entry' | 'return' | 'reject' | 'exit';
export interface Goal {
  name: string;
  text: string;
  kind: 'invariant' | 'always' | 'eventually' | 'leads_to';
  selector?: string;
  events: Event[];
  predicates: Expr[];
  loc: Loc;
  gap?: string;
}
export interface ModuleSpec {
  name: string;
  loc: Loc;
  intent: Level;
  operations: string[];
  atomic: string[];
  fields: Map<string, string>;
  initial: Values;
  tasks: Map<string, Expr>;
  /** Legacy task declarations imply weak fairness. Native declarations select it per operation. */
  weakFair?: Set<string>;
  /** Native model fields refer to members of each operation's single record parameter. */
  recordState?: boolean;
  goals: Goal[];
  gaps: string[];
  origins: Loc[];
  initOrigins: Record<string, Loc>;
}
const name = '[A-Za-z_][A-Za-z_0-9]*';
const symbol = '[A-Za-z_][A-Za-z_0-9./:-]*';
const prec: Record<string, number> = {
  or: 1,
  and: 2,
  '==': 3,
  '!=': 3,
  '<': 3,
  '<=': 3,
  '>': 3,
  '>=': 3,
  '+': 4,
  '-': 4,
  '*': 5
};

// Parse only the scalar, side-effect-free module expression language. Complete token
// consumption prevents an unsupported suffix from silently weakening a property.
export function formula(text: string, loc: Loc): Expr {
  const lexer =
    /\s*(===|!==|==|!=|<=|>=|&&|\|\||[()!<>+*\-]|\d+n?|"(?:[^"\\]|\\.)*"|[A-Za-z_][A-Za-z_0-9]*)/gy;
  const tokens: string[] = [];
  text = text.trim();
  while (lexer.lastIndex < text.length) {
    const token = lexer.exec(text);
    if (!token) throw new Error(`unsupported module expression: ${text}`);
    tokens.push(token[1]);
  }
  const norm: Record<string, string> = { '===': '==', '!==': '!=', '&&': 'and', '||': 'or' };
  let cursor = 0;
  function parse(min: number): Expr {
    const token = tokens[cursor++];
    let e: Expr;
    if (token === '(' || token === 'old') {
      if (token === 'old' && tokens[cursor++] !== '(') throw new Error('expected old(field)');
      e = parse(0);
      if (tokens[cursor++] !== ')') throw new Error('missing closing parenthesis');
      if (token === 'old') e = { op: 'old', args: [e], loc };
    } else if (['-', '!', 'not'].includes(token)) {
      e = { op: token === '-' ? 'neg' : 'not', args: [parse(token === 'not' ? 3 : 6)], loc };
    } else if (token && /^\d/.test(token)) e = { op: 'int', value: token.replace(/n$/, ''), args: [], loc };
    else if (token?.startsWith('"')) e = { op: 'str', value: JSON.parse(token), args: [], loc };
    else if (['true', 'True', 'false', 'False'].includes(token))
      e = { op: 'bool', value: token.toLowerCase() === 'true', args: [], loc };
    else if (token && /^[A-Za-z_]/.test(token)) e = { op: 'var', value: token, args: [], loc };
    else throw new Error(`expected scalar expression in ${text}`);
    while (cursor < tokens.length) {
      const operator = norm[tokens[cursor]] ?? tokens[cursor];
      if ((prec[operator] ?? -1) < min) break;
      cursor++;
      e = { op: operator, args: [e, parse(prec[operator] + 1)], loc };
    }
    return e;
  }
  const result = parse(0);
  if (cursor !== tokens.length) throw new Error(`unsupported expression suffix in ${text}`);
  return result;
}
export function int(value: number): number {
  if (!Number.isInteger(value) || value < -2147483647 || value > 2147483647)
    throw new Error('integer outside supported TLC Int range');
  return value;
}
export function literal(text: string): Scalar {
  if (/^-?\d+n?$/.test(text)) return int(Number(text.replace(/n$/, '')));
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  if (/^"(?:[^"\\]|\\.)*"$/.test(text)) return JSON.parse(text);
  throw new Error(`expected scalar initial value: ${text}`);
}
function splitNames(text: string): string[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
export function parseSpec(ir: SourceIR, source: string): ModuleSpec {
  const lines = ir.moduleSpec!.split(/\r?\n/);
  const sourceLines = source.split(/\r?\n/);
  let nextSourceLine = Math.max(
    0,
    sourceLines.findIndex((l) => l.includes('@module'))
  );
  const lineNumbers = lines.map((raw) => {
    const text = raw.trim();
    if (!text) return nextSourceLine + 1;
    let index = nextSourceLine;
    while (index < sourceLines.length && !sourceLines[index].includes(text)) index++;
    if (index === sourceLines.length) return nextSourceLine + 1;
    nextSourceLine = index + 1;
    return nextSourceLine;
  });
  const location = (i: number): Loc => {
    const line = lineNumbers[i] ?? 1,
      text = (lines[i] ?? '').trim();
    const column = Math.max(0, sourceLines[line - 1]?.indexOf(text) ?? 0) + 1;
    return {
      file: ir.file,
      version: ir.sourceVersion,
      line,
      endLine: line,
      column,
      endColumn: column + text.length
    };
  };
  const spec: ModuleSpec = {
    name: 'module',
    loc: location(0),
    intent: 'bounded_proved',
    operations: [],
    atomic: [],
    fields: new Map(),
    initial: Object.create(null),
    tasks: new Map(),
    goals: [],
    gaps: [],
    origins: [],
    initOrigins: Object.create(null)
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
      .trim()
      .replace(/^\*\s?/, '')
      .trim();
    if (!line) continue;
    const loc = location(i);
    let m: RegExpMatchArray | null;
    try {
      if ((m = line.match(new RegExp(`^@module\\s+(${name})$`)))) {
        spec.name = m[1];
        spec.loc = loc;
      } else if ((m = line.match(/^verify:\s*(bounded_proved|proved|runtime_checked)$/)))
        spec.intent = m[1] as Level;
      else if ((m = line.match(/^(operations|atomic):\s*(.*)$/))) {
        const names = m[2] || lines[++i]?.trim() || '';
        spec[m[1] as 'operations' | 'atomic'].push(...splitNames(names));
        spec.origins.push(loc);
      } else if ((m = line.match(new RegExp(`^state\\s+(${name})\\s*=\\s*(${name}\\.${name})$`)))) {
        if (spec.fields.has(m[1]) || [...spec.fields.values()].includes(m[2]))
          throw new Error(`duplicate state mapping ${line}`);
        spec.fields.set(m[1], m[2]);
        spec.origins.push(loc);
      } else if ((m = line.match(new RegExp(`^init\\s+(${name})\\s*=\\s*(.+)$`)))) {
        if (Object.hasOwn(spec.initial, m[1])) throw new Error(`duplicate initializer ${m[1]}`);
        spec.initial[m[1]] = literal(m[2]);
        spec.initOrigins[m[1]] = loc;
        spec.origins.push(loc);
      } else if ((m = line.match(new RegExp(`^task\\s+(${symbol})\\s+when\\s+(.+)$`)))) {
        if (spec.tasks.has(m[1])) throw new Error(`duplicate task ${m[1]}`);
        spec.tasks.set(m[1], formula(m[2], loc));
        spec.origins.push(loc);
      } else if (
        (m = line.match(
          new RegExp(
            `^(invariant|temporal)\\s+(${name})(?:\\s+on\\s+(${symbol})\\[([^\\]]+)\\])?\\s*:\\s*(.*)$`
          )
        ))
      ) {
        const text = m[5] || lines[++i]?.trim() || '';
        const goal: Goal = {
          name: m[2],
          selector: m[3],
          events: m[4] ? (splitNames(m[4]) as Event[]) : [],
          kind: 'invariant',
          text,
          loc,
          predicates: []
        };
        try {
          if (goal.events.some((e) => !['entry', 'return', 'reject', 'exit'].includes(e)))
            throw new Error('unsupported observation event');
          if (goal.selector && m[1] === 'temporal') throw new Error('temporal selectors are unsupported');
          if (m[1] === 'invariant') goal.predicates = [formula(text, loc)];
          else if (/^(always|eventually)\s/.test(text)) {
            const [, kind, predicate] = text.match(/^(always|eventually)\s+(.+)$/)!;
            goal.kind = kind as 'always' | 'eventually';
            goal.predicates = [formula(predicate, loc)];
          } else {
            const parts = text.split(/\s+leads_to\s+/);
            if (parts.length !== 2) throw new Error('expected always, eventually, or leads_to');
            goal.kind = 'leads_to';
            goal.predicates = parts.map((p) => formula(p, loc));
          }
        } catch (error) {
          goal.gap = String(error);
        }
        if (spec.goals.some((g) => g.name === goal.name)) throw new Error(`duplicate property ${goal.name}`);
        spec.goals.push(goal);
      } else throw new Error(`unsupported module declaration: ${line}`);
    } catch (error) {
      spec.gaps.push(`${ir.file}:${loc.line}: ${String(error)}`);
    }
  }
  for (const field of spec.fields.keys())
    if (!Object.hasOwn(spec.initial, field)) spec.gaps.push(`missing initial value for ${field}`);
  for (const field of Object.keys(spec.initial))
    if (!spec.fields.has(field)) spec.gaps.push(`missing source mapping for ${field}`);
  if (!spec.fields.size || !spec.operations.length)
    spec.gaps.push('expected state mappings and source operations');
  return spec;
}
