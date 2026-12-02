import { separatorCountDefinition } from './sequences.js';
import { splitDefinitions } from './split.js';
import { createHash } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { IndependentConstraints, stringLengthWitness, type Component } from './independent.js';
import { Z3Session, type SolverReply } from './z3-session.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Fn, Loc, RunContext } from '../ir.js';

export interface QueryResult {
  status: 'sat' | 'unsat' | 'unknown';
  values: Record<string, unknown>;
  artifact: string | null;
  resultArtifact?: string;
  version: string;
  reason: string;
}

import type { Sort } from './values.js';
export type SExpr = string | SExpr[];

const setupExecutable = fileURLToPath(new URL('../../.venv/bin/z3', import.meta.url));
let session: Z3Session | undefined;
const checkedPrograms = new Map<string, SolverReply>();
function run(query: string, timeout: number): SolverReply | Promise<SolverReply> {
  if (!process.env.VERYVERI_Z3) {
    // Explicit overrides retain the one-shot protocol, including custom executables waiting for EOF.
    if (!session) {
      try {
        accessSync(setupExecutable, constants.X_OK);
        session = new Z3Session(setupExecutable);
      } catch { /* Use the configured search order below. */ }
    }
    if (session) return session.run(query, timeout);
  }
  for (const executable of new Set([process.env.VERYVERI_Z3, setupExecutable, 'z3'])) {
    if (!executable) continue;
    const reply = spawnSync(executable, ['-in', '-smt2'], {
      input: query,
      encoding: 'utf8',
      timeout: timeout + 2000,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    });
    const code = (reply.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') continue;
    return {
      stdout: reply.stdout ?? '',
      stderr: reply.stderr ?? '',
      code: reply.status,
      signal: reply.signal,
      error: code === 'ETIMEDOUT' ? 'Z3 process timed out' : reply.error?.message,
    };
  }
  throw Error('Z3 executable unavailable (searched VERYVERI_Z3, package .venv/bin/z3, and PATH)');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function parseOutput(text: string): SExpr[] {
  const root: SExpr[] = [];
  const stack = [root];
  const tokens = /\s+|\(|\)|"(?:[^"]|"")*"|[^()"\s]+/gy;
  while (tokens.lastIndex < text.length) {
    const match = tokens.exec(text);
    if (!match) throw Error('Malformed Z3 response');
    const token = match[0];
    if (/^\s/.test(token)) continue;
    if (token === ')') {
      if (stack.length === 1) throw Error('Unexpected closing parenthesis in Z3 response');
      stack.pop();
    } else if (token === '(') {
      const child: SExpr[] = [];
      stack[stack.length - 1].push(child);
      stack.push(child);
    } else stack[stack.length - 1].push(token);
  }
  if (stack.length !== 1) throw Error('Truncated Z3 response');
  return root;
}

function unquote(token: string): string {
  return token
    .slice(1, -1)
    .replace(
      /""|\\u\{([0-9A-Fa-f]{1,6})\}|\\u([0-9A-Fa-f]{4})/g,
      (match, braced: string | undefined, fixed: string | undefined) =>
        match === '""' ? '"' : String.fromCodePoint(parseInt((braced ?? fixed)!, 16)),
    );
}

function attribute(expr: SExpr | undefined, key: string): string | undefined {
  if (
    Array.isArray(expr) &&
    expr.length === 2 &&
    expr[0] === key &&
    typeof expr[1] === 'string' &&
    expr[1].startsWith('"')
  ) {
    return unquote(expr[1]);
  }
  return undefined;
}

function modelValue(expr: SExpr): string | boolean | number {
  if (typeof expr === 'string') {
    if (expr === 'true' || expr === 'false') return expr === 'true';
    if (expr.startsWith('"')) return unquote(expr);
  }
  if (Array.isArray(expr) && expr[0] === 'fp' && expr.length === 4) {
    const bits = expr
      .slice(1)
      .map((x) => {
        if (typeof x !== 'string' || !/^#(?:b[01]+|x[0-9a-f]+)$/i.test(x))
          throw Error('Malformed floating point model');
        return x.startsWith('#b')
          ? x.slice(2)
          : BigInt('0x' + x.slice(2))
              .toString(2)
              .padStart(4 * (x.length - 2), '0');
      })
      .join('');
    if (bits.length !== 64) throw Error('Unexpected floating point width');
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, BigInt('0b' + bits));
    const n = view.getFloat64(0);
    return Object.is(n, -0) ? '-0' : Number.isFinite(n) ? n : String(n);
  }
  if (Array.isArray(expr) && expr[0] === '_' && expr[2] === '11' && expr[3] === '53') {
    const special: Record<string, string | number> = {
      '+zero': 0,
      '-zero': '-0',
      NaN: 'NaN',
      '+oo': 'Infinity',
      '-oo': '-Infinity',
    };
    if (Object.hasOwn(special, String(expr[1]))) return special[String(expr[1])];
  }
  const integer =
    Array.isArray(expr) && expr.length === 2 && expr[0] === '-' && typeof expr[1] === 'string'
      ? `-${expr[1]}`
      : expr;
  if (typeof integer === 'string' && /^-?\d+$/.test(integer)) {
    const n = Number(integer);
    return Number.isSafeInteger(n) ? n : integer;
  }
  throw Error(`Unsupported Z3 model value ${JSON.stringify(expr)}`);
}

function modelValues(model: SExpr | undefined, labels: Map<string, string>): Record<string, unknown> {
  if (!Array.isArray(model) || model.length !== labels.size) throw Error('Incomplete Z3 model values');
  const values = new Map<string, unknown>();
  for (const pair of model) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string')
      throw Error('Malformed Z3 model entry');
    const label = labels.get(pair[0]);
    if (label === undefined || values.has(label)) throw Error(`Unexpected Z3 model alias ${pair[0]}`);
    values.set(label, modelValue(pair[1]));
  }
  return Object.fromEntries(values);
}

function declaration(name: string, sort: Sort): string {
  return `(declare-const ${name} ${sort === 'Float64' ? '(_ FloatingPoint 11 53)' : sort})`;
}

function smtProgram(lines: string[]): string {
  return (
    lines
      .join('\n')
      .replace(/"(?:[^"]|"")*"/g, (literal) =>
        literal.replace(/[^\x20-\x7e]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`),
      ) + '\n'
  );
}

export class Solver {
  private readonly reachability = new Map<string, QueryResult>();
  private readonly independent = new IndependentConstraints();
  private readonly strengthened = new WeakSet<QueryResult>();
  private readonly components = new Map<string, QueryResult>();
  private readonly instances = new WeakMap<Component,{settings:string; result:QueryResult}>();
  constructor(
    private readonly ctx: RunContext,
    private readonly fn: Fn,
  ) {}

  async check(
    declarations: Map<string, Sort>,
    conditions: string[],
    observed: Record<string, string>,
    loc: Loc,
    domain: string[] = [],
    internalReachability = false,
  ): Promise<QueryResult> {
    const timeout = this.ctx.config.timeoutMs;
    if (timeout === 0) {
      return {
        status: 'unknown',
        values: {},
        artifact: null,
        version: 'unavailable',
        reason: 'Z3 timeout is 0 ms',
      };
    }
    const base = [
      '(get-info :version)',
      '(set-option :produce-models true)',
      `(set-option :timeout ${timeout})`,
    ];
    // Include connected domain constraints: a distinct count also constrains its source length.
    // A requested witness is then solved with all input domains restored.
    const terms = [...domain, ...conditions, ...Object.values(observed)];
    if (terms.some((term) => term.includes('(vv_separator_count '))) base.push(separatorCountDefinition);
    if (terms.some((term) => term.includes('(vv_split_'))) base.push(splitDefinitions);
    const variables = (s: string) => s.replace(/"(?:[^"]|"")*"/g, '').match(/\bv[0-9]+_[a-zA-Z0-9_]+/g) ?? [];
    const used = new Set(conditions.flatMap(variables));
    const assertions = conditions.map((term) => `(assert ${term})`);
    const check = ['(check-sat)', '(get-info :reason-unknown)'];
    const groups = domain.map(variables);
    const constraints = new Map<string, number[]>();
    const relevant = new Set<number>();
    groups.forEach((names, i) => {
      if (!names.length) relevant.add(i);
      for (const name of names) {
        const indices = constraints.get(name);
        if (indices) indices.push(i);
        else constraints.set(name, [i]);
      }
    });
    // Set iteration visits symbols added by multi-variable constraints.
    for (const name of used) {
      for (const i of constraints.get(name) ?? []) {
        if (relevant.has(i)) continue;
        relevant.add(i);
        for (const linked of groups[i]) used.add(linked);
      }
    }
    const script = [
      ...base,
      ...[...declarations]
        .filter(([name]) => used.has(name) || !/^v[0-9]+_/.test(name))
        .map(([name, sort]) => declaration(name, sort)),
      ...domain.filter((_, i) => relevant.has(i)).map((term) => `(assert ${term})`),
      ...assertions,
      ...check,
    ];
    const observations = Object.entries(observed);
    const probe = async (program: string[]) => {
      if (!internalReachability || observations.length) return this.execute(program, loc);
      const key = createHash('sha256').update(program.join('\n')).digest('hex');
      const cached = this.reachability.get(key);
      if (cached) return cached;
      const result = await this.execute(program, loc);
      if (result.status !== 'unknown') this.reachability.set(key, result);
      return result;
    };
    const constraintsToCheck = [...domain, ...conditions];
    // A genuine counterexample still comes from one full joint solver model. Try a concrete
    // long string only when it satisfies all domains and every condition together.
    const sample = observations.length && stringLengthWitness(conditions,name=>declarations.get(name)==='String');
    if (sample) {
      const full = [...base,...[...declarations].map(([n,sort])=>declaration(n,sort)),
        ...constraintsToCheck.map(term=>`(assert ${term})`),sample];
      const trial = await this.execute([...full,...check],loc);
      if (trial.status==='sat') {
        const witness=await this.observedModel(full,check,observations,declarations,loc,trial);
        if(witness.status==='sat') return witness;
      }
    }
    const parts =
      constraintsToCheck.length >= 6 &&
      !observations.length &&
      this.independent.split(constraintsToCheck, declarations);
    if (parts) {
      const independent = await this.checkIndependent(
        parts,
        base,
        declarations,
        constraintsToCheck,
        loc,
        internalReachability,
      );
      if (independent) return independent;
    }
    const first = await probe(script);
    // UNSAT survives adding assumptions. A satisfying assignment for a slice
    // can be incompatible with omitted domains, even when no model is requested.
    const complete = relevant.size === domain.length;
    if (first.status === 'unsat' || (complete && (!observations.length || first.status === 'unknown')))
      return first;
    for (const [name, sort] of declarations) base.push(declaration(name, sort));
    base.push(...domain.map((term) => `(assert ${term})`), ...assertions);
    let support = first;
    if (!observations.length || first.status !== 'sat' || !complete) {
      const full = await probe([...base, ...check]);
      if (full.status !== 'sat' || !observations.length) return full;
      support = full;
    }

    return this.observedModel(base,check,observations,declarations,loc,support);
  }

  private async observedModel(base:string[],check:string[],observations:[string,string][],
    declarations:Map<string,Sort>,loc:Loc,support:QueryResult):Promise<QueryResult> {
    const labels = new Map<string, string>();
    let index = 0;
    for (const [label, term] of observations) {
      let alias: string;
      do {
        alias = `vv_observe_${index++}`;
      } while (declarations.has(alias));
      labels.set(alias, label);
      // :named defines the term with its inferred sort. Reflexivity preserves satisfiability.
      base.push(`(assert (= (! ${term} :named ${alias}) ${alias}))`);
    }
    return this.execute(
      [...base, ...check, `(get-value (${[...labels.keys()].join(' ')}))`],
      loc,
      labels,
      support.resultArtifact,
    );
  }

  private async checkIndependent(
    parts: Component[],
    base: string[],
    declarations: Map<string, Sort>,
    constraintsToCheck: string[],
    loc: Loc,
    internalReachability: boolean,
  ): Promise<QueryResult | undefined> {
    const check = ['(check-sat)', '(get-info :reason-unknown)'];
    const certificates = new Map<QueryResult, string[][]>();
    let outcome: QueryResult | undefined;
    let contradiction:Component|undefined;

    const settings = base.join('\n');
    for (const part of parts) {
      const instance = this.instances.get(part);
      let answer = instance?.settings === settings ? instance.result : undefined;
      if (!answer) {
        const program = [
          ...base,
          ...part.sorts.map((sort, i) => declaration('vv_component_' + i, sort)),
          ...part.terms.map((term) => `(assert ${term})`), ...check,
        ];
        const key = program.join('\n');
        answer = this.components.get(key);
        if (!answer) {
          const example=stringLengthWitness(part.terms,name=>part.sorts.length===1 && part.sorts[0]==='String' && name==='vv_component_0');
          if(example) {
            const witness=await this.execute([...program.slice(0,-check.length),example,...check],loc);
            if(witness.status==='sat') {answer=witness;this.strengthened.add(witness);}
          }
          answer ??= await this.execute(program,loc);
        }
        if (answer.status !== 'unknown') {
          this.components.set(key, answer);
          this.instances.set(part,{settings,result:answer});
        }
      }
      if (answer.status === 'unknown') return;
      const instances = certificates.get(answer);
      if (instances) instances.push(part.names);
      else certificates.set(answer, [part.names]);
      outcome = answer;
      if (answer.status === 'unsat') {
        certificates.clear();
        certificates.set(answer,[part.names]);
        contradiction=part;
        break;
      }
    }
    if (outcome) {
      const result: QueryResult = { ...outcome, artifact: null, resultArtifact: undefined, values: {} };
      // Internal probes consume the status only. Public evidence retains the standalone unrenamed
      // conjunction and a replayable certificate for each checked set of renamed constants.
      if (internalReachability && result.status === 'sat') return result;
      const name = `${this.fn.name}-${loc.line}-${loc.column}-check`;
      const full = [
        ...base,
        ...(contradiction ? contradiction.names.map((n,i)=>declaration(n,contradiction.sorts[i]))
          : [...declarations].map(([n, sort]) => declaration(n, sort))),
        ...(contradiction?.original ?? constraintsToCheck).map((term) => `(assert ${term})`),
        ...check,
      ];
      try {
        result.artifact = this.ctx.artifact(name + '.smt2', smtProgram(full));
        result.resultArtifact = this.ctx.artifact(
          name + '.result.json',
          JSON.stringify(
            {
              stage: 'independent-checks',
              inference: contradiction ? 'unsatisfiable subset' : 'satisfiable disjoint components',
              query_artifact: result.artifact,
              status: result.status,
              version: result.version,
              reason: result.reason,
              source_origin: loc,
              values: {},
              components: [...certificates].map(([proof, bindings]) => ({
                query_artifact: proof.artifact,
                result_artifact: proof.resultArtifact,
                status: proof.status,
                ...(this.strengthened.has(proof) ? { strengthened_by_example: true } : {}),
                // Element i binds vv_component_i in the archived component query.
                bindings,
              })),
            },
            null,
            2,
          ) + '\n',
        );
      } catch (err) {
        return { ...result, status: 'unknown', reason: errorMessage(err) };
      }
      return result;
    }
  }

  private async execute(
    lines: string[],
    loc: Loc,
    labels?: Map<string, string>,
    checkResultArtifact?: string,
  ): Promise<QueryResult> {
    const stage = labels ? 'model' : 'check';
    const name = `${this.fn.name}-${loc.line}-${loc.column}-${stage}`;
    // Z3 reads raw non-ASCII bytes in string literals independently.
    const query = smtProgram(lines);
    const result: QueryResult = {
      status: 'unknown',
      values: {},
      artifact: null,
      version: 'unavailable',
      reason: '',
    };
    let reply: SolverReply | undefined;
    try {
      result.artifact = this.ctx.artifact(`${name}.smt2`, query);
      const reusable = !process.env.VERYVERI_Z3
        ? createHash('sha256').update(query).digest('hex')
        : undefined;
      reply = (reusable && checkedPrograms.get(reusable)) || (await run(query, this.ctx.config.timeoutMs));
      if (reply.error) throw Error(reply.error);
      if (reply.signal || (!reply.delimited && reply.code === null))
        throw Error(`Z3 terminated (${reply.signal ?? 'no exit status'})`);
      const responses = parseOutput(reply.stdout);
      const [version, status, why, model] = responses;
      result.version = attribute(version, ':version') ?? 'unavailable';
      const errors = responses
        .map((expr) => attribute(expr, 'error'))
        .filter((message) => message !== undefined);
      if (reply.stderr.trim()) errors.push(reply.stderr.trim());
      if (errors.length) throw Error(errors.join('\n'));
      if (!reply.delimited && reply.code !== 0) throw Error(`Z3 exited with code ${reply.code}`);
      const reason = attribute(why, ':reason-unknown');
      if (
        result.version === 'unavailable' ||
        reason === undefined ||
        responses.length !== (labels ? 4 : 3) ||
        (status !== 'sat' && status !== 'unsat' && status !== 'unknown')
      )
        throw Error('Unexpected Z3 response');
      if (labels) {
        if (status !== 'sat') throw Error(`Z3 model query returned ${status} after sat`);
        result.values = modelValues(model, labels);
      }
      result.status = status;
      if (reusable && reply.delimited && status !== 'unknown' && reply.stdout.length <= 65536) {
        // Keep the checked reply, not its source location or model labels. Each caller still archives
        // its own query/result pair and decodes the values against its own observation map.
        if (checkedPrograms.size >= 4096) checkedPrograms.delete(checkedPrograms.keys().next().value!);
        checkedPrograms.set(reusable, reply);
      }
      result.reason = status === 'unknown' ? reason || 'Z3 returned unknown' : status;
    } catch (err) {
      result.reason = errorMessage(err);
    }
    if (result.artifact !== null) {
      try {
        result.resultArtifact = this.ctx.artifact(
          `${name}.result.json`,
          JSON.stringify(
            {
              stage,
              ...(reply?.delimited ? { protocol: 'reset-delimited' } : {}),
              query_artifact: result.artifact,
              check_result_artifact: checkResultArtifact,
              source_origin: loc,
              stdout: reply?.stdout ?? '',
              stderr: reply?.stderr ?? '',
              exit_code: reply?.code ?? null,
              signal: reply?.signal ?? null,
              status: result.status,
              version: result.version,
              reason: result.reason,
              values: result.values,
            },
            null,
            2,
          ) + '\n',
        );
      } catch (err) {
        return { ...result, status: 'unknown', values: {}, reason: errorMessage(err) };
      }
    }
    return result;
  }
}
