import type { Expr, Fn, Loc, SourceIR } from '../ir.js';

export interface SourceLine {
  text: string;
  start: number;
}
export type Range = (start: number, end: number) => Loc;
export type ParseExpr = (text: string, offset: number, renamed?: string) => Expr;

/** Each line retains its offset into the original comment, including on CRLF files. */
export function commentLines(text: string, offset: number): SourceLine[] {
  const lines: SourceLine[] = [];
  const body = text.replace(/^\/\*+/, (match) => ' '.repeat(match.length)).replace(/\*\/$/, '  ');
  for (const match of body.matchAll(/[^\r\n]+/g)) {
    const prefix = /^\s*\*?\s*/.exec(match[0])![0].length;
    lines.push({ text: match[0].slice(prefix).trimEnd(), start: offset + match.index! + prefix });
  }
  return lines;
}

export function contract(
  fn: Fn,
  lines: SourceLine[],
  parse: ParseExpr,
  range: Range,
  diagnostics: SourceIR['diagnostics'],
): void {
  const marker = lines.findIndex((line) => /^@contract\b/.test(line.text));
  if (marker === -1) return;
  for (const { text, start } of lines.slice(marker + 1)) {
    if (!text) continue;
    const loc = range(start, start + text.length);
    const clause = /^(require|ensure)\s+(.+)$/.exec(text);
    if (clause) {
      const kind = clause[1] as 'require' | 'ensure';
      const suffix = kind === 'require' ? /\s+else\s+reject$/ : /\s+on\s+reject$/;
      const predicate = clause[2].replace(suffix, '');
      fn.clauses.push({
        kind,
        text,
        loc,
        reject: suffix.test(clause[2]),
        expr: parse(predicate, start + text.indexOf(clause[2], kind.length)),
      });
      continue;
    }
    const directive =
      /^(verify|max_downgrade|bounds|modifies|raises|reason|trust_reason)\s*(?::\s*|\s+)(.+)$/.exec(text);
    if (!directive) {
      diagnostics.push({ loc, message: `Unrecognized contract line: ${text}` });
      continue;
    }
    const [, key, value] = directive;
    if (key === 'verify') {
      const intent = /^(unsafe_)?(proved|bounded_proved|runtime_checked)$/.exec(value);
      if (intent && !(intent[1] && intent[2] === 'runtime_checked')) {
        fn.intent = intent[2] as Fn['intent'];
        fn.unsafe = Boolean(intent[1]);
      } else diagnostics.push({ loc, message: `Invalid verification intent: ${value}` });
    } else if (key === 'modifies' || key === 'raises') fn[key] = value;
    else if (key === 'reason' || key === 'trust_reason') fn.trustReason = value;
    else if (key === 'max_downgrade' && /^\d+$/.test(value) && Number.isSafeInteger(+value)) fn.budget = +value;
    else if (key === 'bounds') {
      for (const entry of value.split(',')) {
        const bound = /^\s*([\w.]+)\s*[:=]\s*(-?\d+)\s*\.\.\s*(-?\d+)\s*$/.exec(entry);
        if (
          bound &&
          Number.isSafeInteger(+bound[2]) &&
          Number.isSafeInteger(+bound[3]) &&
          +bound[2] <= +bound[3]
        ) {
          (fn.bounds ??= Object.create(null))[bound[1]] = [+bound[2], +bound[3]];
        } else diagnostics.push({ loc, message: `Invalid integer bound: ${entry}` });
      }
    } else diagnostics.push({ loc, message: `Invalid ${key}: ${value}` });
  }
}
