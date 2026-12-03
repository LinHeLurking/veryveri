import { expandComparison } from '../ir-comparisons.js';
import { integerDivisionTerm } from './division.js';
import { toFloat } from './numbers.js';
import { toInteger } from './integers.js';
import { encodedValue, serializeJson, stringValue } from './text.js';
import { rejoinSplit, splitIndex, splitSequence } from './split.js';
import { unfold, type FoldState } from './fold.js';
import { depend, dependencies, floating, gap, integer, literal, scalar } from './scalars.js';
export { floating } from './scalars.js';
import { astKindTest, type Expr, type Fn, type Loc, type Type } from '../ir.js';
import { compilerEnumValue, nativeParent, syntaxKindCount } from './native.js';
import { createHash } from 'node:crypto';
import { joinSequence, sequenceLookup, readSequence, type SequenceLookup } from './sequences.js';
import { finiteSuffixes, matchRegex } from './regex.js';
import { parsePythonAst, type AstValue } from './python-runtime.js';

export type Sort = 'Int' | 'Bool' | 'String' | 'Float64';
type RecordSchema = Extract<Type, { kind: 'Record' }>;
export interface Value {
  term?: string;
  hole?: boolean;
  plain?: boolean;
  parentIteration?: Value;
  closure?: { expression: Expr; frame: symbol; iteration?: Value };
  runtimeKind?: () => Value;
  stringLookup?: {
    reads: {key: Value; present:Value; value:Value}[];
    read: (key: Value) => {ordinary:Value; present:Value; value:Value; standard?:Value};
  };
  ownKeyCount?: () => { ordinary: Value; length: Value };
  mapCardinality?: () => { ordinary: Value; length: Value };
  constant?: string | number | boolean;
  sort?: Sort;
  fields?: Record<string, Value>;
  deps: string[];
  // Fresh allocations are disjoint from existing objects. Two independent
  // input parameters may still refer to the same object.
  reference?: { fresh:boolean };
  items?: Value[];
  arrayIdentity?: Value[];
  iterableItems?: Value[];
  viewOf?: Value;
  bytesLength?: Value;
  bytes?: Uint8Array;
  nullPrototype?: boolean;
  prototypeKey?: Value;
  sequenceLength?: Value;
  sequenceLookup?: SequenceLookup;
  sequenceOffset?: number;
  splitSource?: {text:Value;separator:string;trimmed?:boolean};
  foldState?: FoldState;
  foldSlot?: 'previous'|'item';
  callbackElements?: {present?: Value; ordinary?: Value}[];
  borrowedElement?: boolean;
  recursiveInput?: boolean;
  singleRecord?: () => {value:Value; ordinary:Value; present?:Value};
  distinctCount?: () => Value;
  setSize?: Value;
  setSource?: Value;
  // JS array lengths are exactly representable in both Int and Float64.
  integerLength?: Value;
  safeIntegerLength?: boolean;
  roundedInteger?: Value;
  pythonMatch?: Value[];
  pythonFunctionClass?: 'ordinary' | (() => Value);
  alternatives?: { condition: string; value: Value }[];
  entries?: { key: Value; value: Value; deleted?: boolean }[];
  gap?: string;
  type?: Type;
}

export interface Hooks {
  moduleState?: (name: string) => Value;
  pathConditions?: readonly string[];
  pathTruth?: (term:string)=>boolean|undefined;
  language: Fn['language'];
  call?: (e: Expr, args: Value[], when: string[]) => Value;
  division?: (e: Expr, denom: Value, when: string[]) => void;
  when?: string[];
  onRaise?: (reason: string, when: string[], loc: Loc) => void;
  onGap?: (reason: string, when: string[], loc: Loc) => void;
}

function parsedValue(value: AstValue): Value {
  if (value === null) return {type:{kind:'Null'},deps:[]};
  if (typeof value === 'string' || typeof value === 'boolean') return literal(value);
  if (Array.isArray(value)) return {type:{kind:'Seq',items:[],pythonList:true},items:value.map(parsedValue),deps:[]};
  if ('integer' in value) return integer(value.integer);
  if ('floating' in value) return floating(value.floating === 'inf' ? Infinity :
    value.floating === '-inf' ? -Infinity : Number(value.floating));
  const fields = Object.fromEntries(Object.entries(value.fields).map(([key,child]) => [key,parsedValue(child)]));
  const types = Object.fromEntries(Object.entries(fields).map(([key,child]) => [key,child.type!]));
  return {fields,type:{kind:'Record',mutable:false,fields:types,astClass:value.node},deps:[]};
}

export class Terms {
  readonly declarations = new Map<string, Sort>();
  readonly domain: string[] = [];
  readonly inputs: Record<string, string> = Object.create(null);
  readonly initial = new Map<string, Value>();
  readonly entryRecords = new WeakSet<Value>();
  readonly moduleStates = new Map<string, Value>();
  moduleState(name: string): Value {
    let state = this.moduleStates.get(name);
    if (!state) {
      state = this.fresh({kind:'Bool'}, name + '.matchesInitializer');
      this.moduleStates.set(name, state);
    }
    return state;
  }

  readonly language: Fn['language'];
  constructor(fn: Fn, types = new Map<string, Type>()) {
    this.language = fn.language;
    for (const param of fn.params)
      this.initial.set(param.name, this.allocate(types.get(param.name) ?? param.type, param.name, true));
  }

  fresh(type: Type, label: string): Value {
    return this.allocate(type, label, false);
  }

  private allocate(
    type: Type, label: string, input: boolean, records = new Map<string, RecordSchema>(),
  ): Value {
    // Python unions inside Optional and TypeScript optional fields have the same tagged representation.
    const optionTypes = type.kind === 'Option' ? type.items.flatMap(t => t.kind === 'Union' ? t.items : [t]) : [];
    const primitive = (t: Type) => ['Literal', 'Int', 'Bool', 'Float64', 'String', 'Null', 'Undefined'].includes(t.kind);
    if (type.kind === 'Option' && optionTypes.length && optionTypes.every(t => primitive(t) ||
        t.kind === 'RuntimeTag' && t.tag === 'function' ||
        t.kind === 'Seq' && t.items.every(primitive) ||
        t.kind === 'Record' && Object.values(t.fields).every(primitive))) {
      const types: Type[] = [...optionTypes, ...(type.absent ?? ['Null']).map((kind) => ({ kind }))];
      const tag = this.allocate({ kind: 'Int' }, label + '.#tag', input);
      this.domain.push(`(<= 0 ${tag.term})`, `(< ${tag.term} ${types.length})`);
      return {
        type,
        deps: [],
        alternatives: types.map((t, i) => ({
          condition: `(= ${tag.term} ${i})`,
          value: this.allocate(t, label + '.#' + i, input, records),
        })),
      };
    }
    if (type.kind === 'Hole') return { type: { kind: 'Undefined' }, hole: true, deps: [] };
    if (type.kind === 'RuntimeTag' && type.tag === 'function' && this.language === 'python') {
      let ordinary: Value | undefined;
      return { type, deps: [], pythonFunctionClass: () =>
        ordinary ??= this.allocate({kind:'Bool'}, label + '.#ordinaryFunction', input) };
    }
    if (type.kind === 'RuntimeTag' || type.kind === 'NonNumber') return { type, deps: [] };
    if (type.kind === 'Null' || type.kind === 'Undefined') return { type, deps: [] };
    if (type.kind === 'Seq' && type.length !== undefined && (type.elements || type.items.length === 1))
      return {
        type,
        deps: [],
        items: Array.from({ length: type.length }, (_, i) =>
          this.allocate(type.elements?.[i] ?? type.items[0], `${label}[${i}]`, input, records),
        ),
      };
    if (type.kind === 'Seq') {
      const length = this.allocate({ kind: 'Int' }, label + '.length', input);
      this.domain.push(`(<= 0 ${length.term})`);
      if (this.language === 'typescript') this.domain.push(`(<= ${length.term} 4294967295)`);
      let count: Value | undefined;
      const item = type.items[0];
      // A sequence slot is allocated only when selected. Resolving its record then
      // exposes exactly the fields of that element while leaving its children lazy.
      const resolved = item?.kind === 'RecordRef' ? records.get(item.name) ?? item : item;
      const lookup = input && type.items.length === 1
        ? sequenceLookup(resolved, label, this.language === 'python',
            (t, key) => this.allocate(t, key, true, records), fact => this.domain.push(fact), () => !!count)
        : undefined;
      const seq: Value = {type,sequenceLength:length,sequenceLookup:lookup,deps:[]};
      if (lookup && resolved.kind === 'Record') seq.singleRecord = () => {
        const first = lookup.slot('0');
        return {value:first.value,ordinary:first.record!,present:first.present};
      };
      const element = type.items.length === 1 ? type.items[0].kind : undefined;
      if (element && ['String', 'Int', 'Bool'].includes(element) && (this.language === 'typescript' || type.pythonList)) {
        const distinctCount = () => {
          if (lookup?.slots.length) return gap('Joint distinct-count and indexed sequence observations need a cardinality model');
          if (!count) {
            count = this.allocate({ kind: 'Int' }, label + '.#distinct', input);
            this.domain.push(`(<= 0 ${count.term} ${length.term})`, `(= (= ${count.term} 0) (= ${length.term} 0))`);
            // A sparse JS array yields undefined for a hole during Set construction.
            if (element === 'Bool') this.domain.push(`(<= ${count.term} ${this.language === 'typescript' ? 3 : 2})`);
          }
          return count;
        };
        return {...seq,distinctCount};
      }
      return seq;
    }
    if (type.kind === 'Record') {
      const enclosing = type.recordName ? new Map(records).set(type.recordName, type) : records;
      const fields = Object.fromEntries(
        Object.entries(type.fields).map(([key, field]) => [
          key,
          this.allocate(field, `${label}.${key}`, input, enclosing),
        ]),
      );
      if (type.syntaxKind === 'other' && !fields.kind) {
        // Keep the discriminant readable on the catch-all partition. Its integer
        // is independent of other fields and excludes every explicitly split kind.
        const kind = this.allocate({ kind: 'Int' }, label + '.kind', input);
        this.domain.push(`(<= 0 ${kind.term} ${syntaxKindCount})`);
        for (const excluded of type.excludedKinds ?? [])
          this.domain.push(`(not (= ${kind.term} ${excluded}))`);
        fields.kind = { ...scalar('Float64', `((_ to_fp 11 53) RNE (to_real ${kind.term}))`), integerLength: kind };
      }
      const record = { type, fields, deps: [], reference:{fresh:false}, recursiveInput: input && enclosing.size > 0 };
      if (input) this.entryRecords.add(record);
      return record;
    }
    const nativeMap = type.kind === 'Map' && !type.stringDictionary && this.language === 'typescript';
    if (input && type.kind === 'Map' && (nativeMap || type.items.length === 2 && type.items.every(t => t.kind === 'String'))) {
      let ordinary: Value | undefined;
      let length: Value | undefined;
      let prototype: Value | undefined;
      const standard = () =>
        type.stringDictionary
          ? (prototype ??= this.allocate({ kind: 'Bool' }, label + '.#standardPrototype', true))
          : undefined;
      const plain = () => (ordinary ??= this.allocate({ kind: 'Bool' }, label + '.#ordinary', true));
      const size = () => {
        if (!length) {
          length = this.allocate({ kind: 'Int' }, label + '.#keyCount', true);
          this.domain.push(`(<= 0 ${length.term})`);
        }
        return { ordinary: plain(), length };
      };
      const mapCardinality = nativeMap ? size : undefined;
      if (nativeMap && !(type.items.length === 2 && type.items.every(t => t.kind === 'String')))
        return { type, deps: [], mapCardinality };
      const reads: NonNullable<Value['stringLookup']>['reads'] = [];
      return {
        type,
        deps: [],
        ownKeyCount: nativeMap ? undefined : size,
        mapCardinality,
        stringLookup: {
          reads,
          read: (key) => {
            const seen = reads.find((r) => r.key.term === key.term);
            if (seen) return { ...seen, ordinary: plain(), standard: standard() };
            const name = label + '.#lookup' + reads.length;
            const present = this.allocate({ kind: 'Bool' }, name + '.present', true);
            const value = this.allocate({ kind: 'String' }, name + '.value', true);
            const observedKey = this.allocate({ kind: 'String' }, name + '.key', true);
            this.domain.push(`(= ${observedKey.term} ${key.term})`);
            for (const prior of reads) {
              this.domain.push(
                `(=> (= ${key.term} ${prior.key.term}) (and (= ${present.term} ${prior.present.term}) (= ${value.term} ${prior.value.term})))`,
              );
            }
            reads.push({ key, present, value });
            const distinct = reads.map((entry, i) => {
              const unique = reads.slice(0, i).map((other) => `(distinct ${other.key.term} ${entry.key.term})`);
              return `(ite ${unique.length ? '(and ' + [entry.present.term, ...unique].join(' ') + ')' : entry.present.term} 1 0)`;
            });
            this.domain.push(`(>= ${size().length.term} (+ ${distinct.join(' ')}))`);
            return { ordinary: plain(), present, value, standard: standard() };
          },
        },
      };
    }
    const inspectKind = type.kind === 'Unknown' && this.language === 'typescript' && label.includes('.');
    const inspectDict = type.kind === 'Map' && this.language === 'python';
    if (input && (inspectKind || inspectDict)) {
      // A type guard or key count can inspect an input without inventing a model for its payload.
      let kind: Value | undefined;
      let keys: { ordinary: Value; length: Value } | undefined;
      const tags = ['null', 'undefined', 'string', 'number', 'bigint', 'boolean', 'symbol', 'function', 'object'];
      return {
        type, ...(type.kind === 'Map' && !type.items.length ? {deps: [], reference:{fresh:false}} : gap(`Unsupported type ${type.kind} at ${label}`)),
        runtimeKind: inspectKind ? () => kind ??= this.allocate({ kind: 'Literal', values: tags }, label + '.#kind', true) : undefined,
        ownKeyCount: () => {
          if (!keys) {
            const ordinary = this.allocate({ kind: 'Bool' }, label + '.#ordinary', true);
            const length = this.allocate({ kind: 'Int' }, label + '.#keyCount', true);
            this.domain.push(`(<= 0 ${length.term})`);
            if (inspectKind) this.domain.push(`(<= ${length.term} 4294967295)`);
            keys = { ordinary, length };
          }
          return keys;
        },
      };
    }
    const members = type.kind === 'Literal'
      ? type.values.map(v => typeof v === 'number' && this.language === 'typescript' ? floating(v) : literal(v))
      : [];
    const sort = type.kind === 'Literal' ? members[0]?.sort : type.kind;
    if (
      (sort !== 'Int' && sort !== 'Bool' && sort !== 'String' && sort !== 'Float64') ||
      members.some((member) => member.sort !== sort)
    ) {
      return { ...gap(`Unsupported type ${type.kind} at ${label}`), type };
    }
    const term = `v${this.declarations.size}_${label.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    this.declarations.set(term, sort);
    if (sort === 'String') this.domain.push(`(str.in_re ${term} (re.* (re.range "\\u{0}" "\\u{ffff}")))`);
    if (input) this.inputs[label] = term;
    if (members.length) {
      const choices = members.map((member) => `(= ${term} ${member.term})`);
      this.domain.push(choices.length === 1 ? choices[0] : `(or ${choices.join(' ')})`);
    }
    return {
      term,
      sort,
      type,
      deps: [],
      constant: type.kind === 'Literal' && type.values.length === 1 ? type.values[0] : undefined,
    };
  }
}

function collectionSize(base: Value): Value {
    if (base.setSize) return base.setSize;
    if (!base.entries) return gap('Unknown collection size', [base]);
    const present = base.entries.map((entry, i) =>
      entry.deleted
        ? literal(false)
        : fold(
            'and',
            base.entries!.slice(i + 1).map((next) => {
              const equal = sameKey(entry.key, next.key);
              return equal.term ? scalar('Bool', `(not ${equal.term})`, [equal]) : equal;
            }),
          ),
    );
    const failed = present.find((x) => x.gap);
    if (failed) return failed;
    if (!present.length) return integer('0');
    const size = '(+ ' + present.map((x) => `(ite ${x.term} 1 0)`).join(' ') + ')';
    return scalar('Int', size, [base]);
  }

function field(base: Value, name: string): Value {
  if (base.gap) return base;
  if (base.foldState) return observeChoices({deps:base.deps,alternatives:unfold(base.foldState)}, v=>field(v,name));
  if (name === 'kind' && base.type?.kind === 'Record' && typeof base.type.syntaxKind === 'number')
    return floating(base.type.syntaxKind);
  if (name === 'size' && (base.entries || base.setSize)) {
    const size = collectionSize(base);
    return size.gap ? size : { ...scalar('Float64', `((_ to_fp 11 53) RNE (to_real ${size.term}))`, [base]), integerLength: size };
  }
  if (name === 'length' && base.sort === 'String') {
    const size = scalar('Int', `(str.len ${base.term})`, [base]);
    return { ...scalar('Float64', `((_ to_fp 11 53) RNE (to_real ${size.term}))`, [base]), integerLength: size };
  }
  if (name === 'length' && base.sequenceLength)
    return { ...scalar('Float64', `((_ to_fp 11 53) RNE (to_real ${base.sequenceLength.term}))`, [base]), integerLength: base.sequenceLength, safeIntegerLength:true };
  if (name === 'length' && base.items) return floating(base.items.length);
  if (base.plain && base.fields && !Object.hasOwn(base.fields, name) && !(name in Object.prototype))
    return { type: { kind: 'Undefined' }, deps: base.deps };
  if (!base.fields || !Object.prototype.hasOwnProperty.call(base.fields, name))
    return gap(`Unknown field ${name}`, [base]);
  return depend(base.fields[name], [base]);
}

export function readPath(env: Map<string, Value>, target: string): Value {
  const [root, ...keys] = target.split('.');
  return keys.reduce(field, env.get(root) ?? gap(`Unknown variable ${root}`));
}

/** Rebuild current bindings sharing the receiver. Entry snapshots and sibling paths retain their old values. */
export function writePath(env: Map<string, Value>, target: string, value: Value): Value {
  const keys = target.split('.');
  const name = keys.pop()!;
  if (!keys.length) {
    env.set(name, value);
    return value;
  }
  const base = readPath(env, keys.join('.'));
  if (
    base.gap ||
    !base.fields ||
    (base.type?.kind === 'Record' && !base.type.mutable) ||
    !Object.prototype.hasOwnProperty.call(base.fields, name)
  ) {
    return gap(base.gap ?? `Unsupported field assignment ${target}`, [base, value]);
  }
  function containsReceiver(v: Value): boolean {
    return (
      v.fields === base.fields ||
      [...Object.values(v.fields ?? {}), ...(v.items ?? []), ...(v.entries ?? []).map((e) => e.value)].some(
        containsReceiver,
      )
    );
  }
  if (containsReceiver(value)) return gap(`Cyclic assignment ${target}`, [base, value]);

  const updated = { ...base.fields, [name]: value };
  const replacements = new Map<Record<string, Value>, Record<string, Value>>([[base.fields, updated]]);
  const rewrittenMaps = new Map<NonNullable<Value['entries']>, NonNullable<Value['entries']>>();
  function rewrite(v: Value): Value {
    if (v.entries) {
      const prior = rewrittenMaps.get(v.entries);
      if (prior) return { ...v, entries: prior };
      const entries = v.entries.map((entry) => ({ ...entry, value: rewrite(entry.value) }));
      if (!entries.some((entry, i) => entry.value !== v.entries![i].value)) return v;
      rewrittenMaps.set(v.entries, entries);
      return { ...v, entries };
    }
    if (v.items) {
      const items = v.items.map(rewrite);
      return items.some((item, i) => item !== v.items![i]) ? { ...v, items, arrayIdentity:v.arrayIdentity ?? v.items } : v;
    }
    if (!v.fields) return v;
    let fields = replacements.get(v.fields);
    if (!fields) {
      fields = v.fields;
      for (const [key, child] of Object.entries(v.fields)) {
        const next = rewrite(child);
        if (next !== child) fields = { ...fields, [key]: next };
      }
      replacements.set(v.fields, fields);
    }
    return fields === v.fields ? v : { ...v, fields, deps: dependencies([v, ...Object.values(fields)]) };
  }
  for (const [key, binding] of env) env.set(key, rewrite(binding));
  return value;
}

function exactInteger(value: Value): Value | undefined {
  return value.integerLength ?? (typeof value.constant === 'number' && Number.isSafeInteger(value.constant)
    ? integer(String(value.constant)) : undefined);
}

// Short-circuit operators and conditional expressions both select an operand.
// Mixed result types keep their guards until a later operation observes the value.
function selectValue(test: Value, yes: Value, no: Value): Value {
  const sources = [test, yes, no];
  if (yes.gap || no.gap) return gap((yes.gap ?? no.gap)!, sources);
  if (yes.term && no.term && yes.sort && yes.sort === no.sort) {
    const value = scalar(yes.sort, `(ite ${test.term} ${yes.term} ${no.term})`, sources);
    if (yes.sort === 'Float64' && (yes.safeIntegerLength || Number.isSafeInteger(yes.constant)) &&
        (no.safeIntegerLength || Number.isSafeInteger(no.constant))) {
      const a = exactInteger(yes), b = exactInteger(no);
      // Arithmetic may add a 32-bit offset to this narrower bound without rounding.
      const small = (v: Value) => !!v.safeIntegerLength || (typeof v.constant === 'number' && Math.abs(v.constant) <= 4294967295);
      if (a && b) return { ...value, safeIntegerLength:small(yes) && small(no),
        integerLength:scalar('Int', `(ite ${test.term} ${a.term} ${b.term})`, sources) };
    }
    return value;
  }
  return {
    deps: dependencies(sources),
    alternatives: [
      { condition: test.term!, value: yes },
      { condition: `(not ${test.term})`, value: no },
    ],
  };
}

function observeChoices(
  base: Value, visit: (value: Value, when: string[]) => Value, when: string[] = [],
): Value {
  if (!base.alternatives) return visit(base, when);
  const choices = base.alternatives.map(({ condition, value }) => ({
    condition, value: observeChoices(value, visit, [...when, condition]),
  }));
  return choices.slice(0, -1).reduceRight(
    (tail, choice) => selectValue(scalar('Bool', choice.condition, [base]), choice.value, tail),
    choices.at(-1)!.value,
  );
}

function ordinaryMapping(guard: string, reason: string, hooks: Hooks, loc: Loc): Value | undefined {
  if (hooks.pathConditions?.includes(guard) || hooks.pathTruth?.(guard) === true) return;
  if (!hooks.onGap) return gap(reason);
  hooks.onGap(reason, [...(hooks.when ?? []), `(not ${guard})`], loc);
}

function mappingRead(base: Value, key: Value, fallback: Value | undefined, hooks: Hooks, loc: Loc): Value {
  if (!base.stringLookup || key.sort !== 'String' || !key.term)
    return gap('Mapping lookup requires a modeled string key', [base,key]);
  const {ordinary,present,value} = base.stringLookup.read(key);
  const reason = base.mapCardinality
    ? 'Map lookup may invoke a custom method or proxy trap'
    : 'Dictionary lookup may invoke a getter, proxy trap or custom mapping protocol';
  return ordinaryMapping(ordinary.term!, reason, hooks, loc) ??
    depend(fallback ? selectValue(present,value,fallback) : present, [base,key]);
}

function binary(e: Expr, a: Value, b: Value, hooks: Hooks): Value {
  const args = [a, b];
  const { op } = e;
  if (op === '==' || op === '!=') {
    const observed = a.runtimeKind ? a : b;
    const other = observed === a ? b : a;
    if (observed.runtimeKind && ['Null', 'Undefined'].includes(other.type?.kind ?? ''))
      return binary(e, observed.runtimeKind(), literal(other.type!.kind.toLowerCase()), hooks);
  }
  if (a.gap || b.gap) return gap(a.gap ?? b.gap!, args);
  if (op === 'sameReference' || op === 'differentReference' ||
      hooks.language === 'typescript' && (op === '==' || op === '!=')) {
    if (a.reference && b.reference &&
        (a.reference === b.reference || a.reference.fresh || b.reference.fresh)) {
      const equal = a.reference === b.reference;
      return depend(literal((op === 'sameReference' || op === '==') === equal),args);
    }
    if (op === 'sameReference' || op === 'differentReference')
      return gap('Reference identity between independent inputs is unknown',args);
  }
  if (hooks.language === 'typescript' && (op === '==' || op === '!=') && a.prototypeKey && b.prototypeKey)
    return depend(binary(e,a.prototypeKey,b.prototypeKey,hooks),args);
  if (hooks.language === 'typescript' && (op === '==' || op === '!=') &&
      (a.type?.kind === 'RuntimeTag' && ['object','function'].includes(a.type.tag) && b.sort ||
       b.type?.kind === 'RuntimeTag' && ['object','function'].includes(b.type.tag) && a.sort))
    return scalar('Bool', String(op === '!='), args);
  if (a.alternatives || b.alternatives) {
    const choices = (a.alternatives ?? b.alternatives)!;
    if (!['==', '!='].includes(op)) return gap('Operation requires narrowing the optional value', args);
    const predicates: string[] = [];
    for (const { condition, value } of choices) {
      const pred = a.alternatives ? binary(e, value, b, hooks) : binary(e, a, value, hooks);
      if (!pred.term) return gap(pred.gap ?? 'Unmodeled optional comparison', args);
      if (pred.term !== 'false') predicates.push(pred.term === 'true' ? condition : `(and ${condition} ${pred.term})`);
    }
    return scalar('Bool', predicates.length === 0 ? 'false' : predicates.length === 1 ? predicates[0] : `(or ${predicates.join(' ')})`, args);

  }
  if (hooks.language === 'python' && ['<', '<=', '>', '>='].includes(op) &&
      (a.sort === 'Bool' || b.sort === 'Bool') && [a, b].every(v => v.term && (v.sort === 'Int' || v.sort === 'Bool'))) {
    const asInteger = (v: Value) => v.sort === 'Bool' ? `(ite ${v.term} 1 0)` : v.term;
    return scalar('Bool', `(${op} ${asInteger(a)} ${asInteger(b)})`, args);
  }
  if (a.term && b.term && a.sort && b.sort && a.sort !== b.sort && (op === '==' || op === '!=')) {
    if (hooks.language === 'typescript' || a.sort === 'String' || b.sort === 'String')
      return depend(literal(op === '!='), args);
    // Python compares bool, int and float numerically. Keep the integer exact even beyond 2^53.
    const numeric = (v: Value) => v.sort === 'Bool' ? `(ite ${v.term} 1 0)`
      : v.sort === 'Float64' ? `(fp.to_real ${v.term})` : v.term!;
    const float = a.sort === 'Float64' ? a : b.sort === 'Float64' ? b : undefined;
    let equal = `(= ${numeric(a)} ${numeric(b)})`;
    if (float) equal = `(and (not (fp.isNaN ${float.term})) (not (fp.isInfinite ${float.term})) ${equal})`;
    return scalar('Bool', op === '==' ? equal : `(not ${equal})`, args);
  }
  if (a.term && b.term && a.sort && a.sort === b.sort) {
    if ((op === '==' || op === '!=') && a.constant !== undefined && b.constant !== undefined)
      return scalar('Bool', String((a.constant === b.constant) === (op === '==')), args);
    if (a.sort === 'Float64') {
      // Rounding an integer to binary64 preserves its order against any safe
      // integer. A JavaScript array length is at most 2^32-1.
      if ((a.roundedInteger || b.roundedInteger) && ['==','!=','<','>','<=','>='].includes(op)) {
        const bounded = a.roundedInteger ? b : a;
        if (bounded.safeIntegerLength || Number.isSafeInteger(bounded.constant)) {
          const left = a.roundedInteger ?? exactInteger(a), right = b.roundedInteger ?? exactInteger(b);
          if (left && right) return depend(binary(e,left,right,hooks), args);
        }
      }
      if ((a.integerLength || b.integerLength) && ['==', '!=', '<', '>', '<=', '>='].includes(op)) {
        const left = exactInteger(a), right = exactInteger(b);
        if (left && right) return depend(binary(e, left, right, hooks), args);
      }
      const relation: Record<string, string> = {
        '==': 'fp.eq',
        '!=': 'fp.eq',
        '<': 'fp.lt',
        '<=': 'fp.leq',
        '>': 'fp.gt',
        '>=': 'fp.geq',
      };
      if (relation[op]) {
        const comparison = `(${relation[op]} ${a.term} ${b.term})`;
        return scalar('Bool', op === '!=' ? `(not ${comparison})` : comparison, args);
      }
      const arithmetic: Record<string, string> = {
        '+': 'fp.add',
        '-': 'fp.sub',
        '*': 'fp.mul',
        jsdiv: 'fp.div',
      };
      if (op==='+' || op==='-') {
        const constant=a.safeIntegerLength?b:a;
        if ((a.safeIntegerLength||b.safeIntegerLength) && typeof constant.constant==='number' &&
            Number.isSafeInteger(constant.constant) && Math.abs(constant.constant)<=4294967295) {
          // A native array length plus or minus a 32-bit offset is still exactly representable.
          const integral=scalar('Int',`(${op} ${exactInteger(a)!.term} ${exactInteger(b)!.term})`,args);
          return {...scalar('Float64',`(${arithmetic[op]} RNE ${a.term} ${b.term})`,args),integerLength:integral};
        }
      }
      if (arithmetic[op]) return scalar('Float64', `(${arithmetic[op]} RNE ${a.term} ${b.term})`, args);
      return gap(`Unsupported Float64 operation ${op}`, args);
    }
    if (op === '+' && a.sort === 'String' && typeof a.constant === 'string' && typeof b.constant === 'string') {
      if (hooks.language === 'python' && /[\ud800-\udbff]$/.test(a.constant) && /^[\udc00-\udfff]/.test(b.constant))
        return gap('Adjacent Python surrogate code points need a distinct string representation', args);
      return depend(literal(a.constant + b.constant), args);
    }
    if (op === '+' && a.sort === 'String') return scalar('String', `(str.++ ${a.term} ${b.term})`, args);
    if (op === '==' || op === '!=')
      return scalar('Bool', `(${op === '==' ? '=' : 'distinct'} ${a.term} ${b.term})`, args);
    if (a.sort === 'Int') {
      if (['<', '<=', '>', '>='].includes(op)) return scalar('Bool', `(${op} ${a.term} ${b.term})`, args);
      if (['+', '-', '*'].includes(op)) return scalar('Int', `(${op} ${a.term} ${b.term})`, args);
      if (op === '//' || op === '%' || op === 'truncdiv' || op === 'truncmod' || op === '/') {
        hooks.division?.(e, b, hooks.when ?? []);
        if (op === '/') return gap('Float64 division result', args);
        return scalar('Int', integerDivisionTerm(op, a.term, b.term), args);
      }
    }
  }
  if (
    hooks.language === 'typescript' &&
    ['<', '>', '<=', '>='].includes(op) &&
    [a, b].every((v) => v.type?.kind === 'Undefined' || v.sort === 'Float64') &&
    [a, b].some((v) => v.type?.kind === 'Undefined')
  )
    return literal(false);
  if (a.type?.kind === 'NonNumber' || b.type?.kind === 'NonNumber')
    return gap('Non-numeric value needs a finer runtime tag');
  if (
    ['==', '!='].includes(op) &&
    (a.type?.kind === 'Null' ||
      a.type?.kind === 'Undefined' ||
      b.type?.kind === 'Null' ||
      b.type?.kind === 'Undefined')
  )
    return scalar('Bool', String((a.type?.kind === b.type?.kind) === (op === '==')), args);
  return gap(`Unsupported operands for ${op}`, args);
}

function runtimeTest(op: string, tagName: Expr['value'], x: Value): Value {
  if (op === 'typeof' && x.runtimeKind) {
    const k = x.runtimeKind();
    return scalar('String', `(ite (= ${k.term} "null") "object" ${k.term})`, [x, k]);
  }
  if (x.gap) return x;
  if (x.mapCardinality && (op === 'typeof' || op === 'isArray'))
    return gap('Structural Map annotation does not determine the runtime class or callable tag', [x]);
  if (x.alternatives) {
    const cases = x.alternatives.map(({ condition, value }) => ({
      condition,
      v: runtimeTest(op, tagName, value),
    }));
    const failed = cases.find(({ v }) => !v.term);
    if (failed) return failed.v;
    const term = cases.slice(0, -1).reduceRight(
      (tail, c) => `(ite ${c.condition} ${c.v.term} ${tail})`,
      cases.at(-1)!.v.term!,
    );
    return scalar(op === 'typeof' ? 'String' : 'Bool', term, [x, ...cases.map((c) => c.v)]);
  }
  const tag =
    x.type?.kind === 'RuntimeTag'
      ? x.type.tag
      : x.sort === 'Int'
        ? 'bigint'
        : x.sort === 'Float64'
          ? 'number'
          : x.sort === 'Bool'
            ? 'boolean'
            : x.sort === 'String'
              ? 'string'
              : x.type?.kind === 'Undefined'
                ? 'undefined'
                : x.type && ['Null', 'Map', 'Set', 'Seq', 'Record'].includes(x.type.kind)
                  ? 'object'
                  : undefined;
  if (!tag) return gap('Unknown runtime type');
  if (op === 'typeof') return depend(literal(tag), [x]);
  if (op === 'pyIs' && tag === 'function' && !x.closure)
    return gap('Callable annotation does not determine the Python runtime class', [x]);
  if (op === 'pyIs' && tagName === 'list' && x.type?.kind === 'Seq' && !x.type.pythonList)
    return gap('Sequence annotation does not determine the Python runtime class');
  if (op === 'isArray') return scalar('Bool', String(x.type?.kind === 'Seq'), [x]);
  const yes =
    tagName === 'int'
      ? tag === 'bigint' || tag === 'boolean'
      : tagName === 'list'
        ? x.type?.kind === 'Seq'
        : tagName === 'bool'
          ? tag === 'boolean'
          : tagName === 'float'
            ? tag === 'number'
            : tagName === 'str' && tag === 'string';
  return scalar('Bool', String(yes), [x]);
}

export function truth(v: Value, python: boolean): Value {
  if (v.gap || v.sort === 'Bool') return v;
  if (v.pythonMatch) return literal(true);
  if (v.alternatives) {
    return fold(
      'or',
      v.alternatives.map(({ condition, value }) =>
        fold('and', [scalar('Bool', condition, [v]), truth(value, python)]),
      ),
    );
  }
  if (typeof v.constant === 'string') return depend(literal(v.constant.length !== 0), [v]);
  if (typeof v.constant === 'number') return depend(literal(v.constant !== 0 && (python || !Number.isNaN(v.constant))), [v]);
  if (v.sort === 'Int' && /^-?\d+$/.test(v.term ?? '')) return depend(literal(v.term !== '0'), [v]);
  if (v.sort === 'String') return scalar('Bool', `(distinct ${v.term} "")`, [v]);
  if (v.sort === 'Int') return scalar('Bool', `(distinct ${v.term} 0)`, [v]);
  // Converting a nonzero integer length to IEEE-754 cannot produce zero or NaN.
  // Keep length truth tests in integer arithmetic instead of mixing Real and FloatingPoint.
  if (v.sort === 'Float64' && v.integerLength?.term)
    return scalar('Bool', `(distinct ${v.integerLength.term} 0)`, [v,v.integerLength]);
  if (v.sort === 'Float64')
    return scalar(
      'Bool',
      python ? `(not (fp.isZero ${v.term}))` : `(not (or (fp.isZero ${v.term}) (fp.isNaN ${v.term})))`,
      [v],
    );
  if (['Null', 'Undefined'].includes(v.type?.kind ?? '')) return literal(false);
  if (v.closure || v.pythonFunctionClass === 'ordinary') return depend(literal(true), [v]);
  if (python && v.pythonFunctionClass)
    return gap('Python callable instance truth may invoke __bool__ or __len__', [v]);
  if (v.type?.kind === 'Set' && (v.entries || v.setSize))
    return python ? truth(collectionSize(v), true) : literal(true);
  if (!python && (v.fields || v.items || v.entries || v.mapCardinality || v.sequenceLength || v.type?.kind === 'RuntimeTag'))
    return literal(true);
  if (python && v.type?.kind === 'Seq' && v.type.pythonList && v.sequenceLength) return scalar('Bool', `(distinct ${v.sequenceLength.term} 0)`, [v]);
  if (python && v.items) return literal(v.items.length !== 0);
  return gap('Unmodeled truth value', [v]);
}

function recordExpr(e: Expr, evaluate: (expr: Expr) => Value, language: Fn['language']): Value {
  const update = e.op === 'update';
  const base = update && e.args.length ? evaluate(e.args[0]) : undefined;
  if (update && (!base?.fields || base.gap))
    return gap(base?.gap ?? 'Unsupported record update', base ? [base] : []);
  const fields: Record<string, Value> = Object.assign(Object.create(null), base?.fields);
  const sources = base ? [base] : [];
  for (const init of e.args.slice(update ? 1 : 0)) {
    if (init.op === 'recordSpread') {
      const other = evaluate(init.args[0]);
      if (!other.plain || !other.fields) return gap(other.gap ?? 'Object spread needs known own enumerable fields', [...sources,other]);
      Object.assign(fields, other.fields);
      sources.push(other);
      continue;
    }
    if (init.op !== 'fieldInit' || typeof init.value !== 'string' || init.args.length !== 1)
      return gap('Unsupported field initializer', sources);
    const item = evaluate(init.args[0]);
    sources.push(item);
    if (base?.fields && !base.plain && !Object.prototype.hasOwnProperty.call(base.fields, init.value)) {
      return gap(`Unknown field in record update: ${init.value}`, sources);
    }
    fields[init.value] = item;
  }
  const failed = sources.find((source) => source.gap);
  if (failed) return gap(failed.gap!, sources);
  const mutable =
    typeof e.value === 'boolean' ? e.value : base?.type?.kind === 'Record' ? base.type.mutable : true;
  const type: Type = {
    kind: 'Record',
    mutable,
    fields: Object.fromEntries(
      Object.entries(fields).map(([key, v]) => [key, v.type ?? { kind: 'Unknown' }]),
    ),
  };
  return { fields, type, reference:{fresh:true}, plain: language === 'typescript' && (e.op === 'record' || base?.plain), deps: dependencies(sources) };
}

/** Partition numeric reads, keeping the out-of-range case and Python's negative aliases. */
export function indexCases(
  base: Value,
  index: Value,
  python: boolean,
): { condition: string; value: Value; error?: string }[] | undefined {
  if (base.foldState) {
    const options: {condition:string; value:Value; error?:string}[]=[];
    for (const branch of unfold(base.foldState)){
      const parts=indexCases(branch.value,index,python);
      if (!parts) return;
      for (const part of parts) options.push({...part,condition:part.condition==='true' ? branch.condition : `(and ${branch.condition} ${part.condition})`});
    }
    return options;
  }
  if (index.sort === 'String' && index.term && (python && base.type?.kind === 'Map' && base.entries ||
      !python && base.plain && base.fields)) {
    let entries: Map<string, Value> | undefined;
    if (base.fields) entries = new Map(Object.entries(base.fields));
    else if (base.entries?.every(entry => typeof entry.key.constant === 'string' && !entry.deleted))
      entries = new Map(base.entries.map(entry => [String(entry.key.constant), entry.value]));
    if (entries) {
      const keys = index.type?.kind === 'Literal' ? index.type.values : [index.constant];
      if (keys.length && keys.every((k): k is string => typeof k === 'string' && entries.has(k))) {
        const selected = keys.slice(0,-1).reduceRight((tail, k) =>
          selectValue(sameKey(index, literal(k)), entries.get(k)!, tail), entries.get(keys.at(-1)!)!);
        return [{condition:'true', value:depend(selected, [base,index])}];
      }
      if (python) {
        const options = [...entries].map(([key, value]) => ({ condition: sameKey(index,literal(key)).term!, value }));
        const missing = options.length ? '(not (or ' + options.map(o => o.condition).join(' ') + '))' : 'true';
        return [...options,{condition:missing,error:'KeyError',value:{type:{kind:'Null'},deps:base.deps}}];
      }
    }
  }
  if (base.splitSource) return splitIndex(base,index,python);
  if (base.sequenceLookup && !base.items) return readSequence(base,index,python);
  if (
    index.sort === 'String' &&
    index.term &&
    (base.stringLookup && !base.mapCardinality || (!python && base.plain && base.fields))
  ) {
    const deps = dependencies([base, index]);
    const absent: Value = { type: { kind: python ? 'Null' : 'Undefined' }, deps };
    const inherited = (missing: string, standard: string) => {
      // Ordinary objects inherit the unmodified native methods and __proto__ accessor. A null
      // prototype supplies undefined for all absent keys. Exotic property access has its own exit.
      const methods = Object.getOwnPropertyNames(Object.prototype).filter((k) => k !== '__proto__');
      const match = (k: string) => sameKey(index, literal(k)).term!;
      const fn = fold(
        'or',
        methods.map((k) => sameKey(index, literal(k))),
      ).term!;
      const proto = match('__proto__');
      return [
        { condition: `(and ${missing} (not (and ${standard} (or ${fn} ${proto}))))`, value: absent },
        {
          condition: `(and ${missing} ${standard} ${fn})`,
          value: { type: { kind: 'RuntimeTag', tag: 'function' } as Type, prototypeKey: index, deps },
        },
        {
          condition: `(and ${missing} ${standard} ${proto})`,
          value: { type: { kind: 'RuntimeTag', tag: 'object' } as Type, prototypeKey: index, deps },
        },
      ];
    };
    if (base.stringLookup) {
      const { ordinary, present, value, standard } = base.stringLookup.read(index);
      const missing = `(and ${ordinary.term} (not ${present.term}))`;
      const own = {
        condition: `(and ${ordinary.term} ${present.term})`,
        value: depend(value, [base, index]),
      };
      const custom = {
        condition: `(not ${ordinary.term})`,
        value: gap('Dictionary lookup may invoke a getter, proxy trap or custom mapping protocol', [
          base,
          index,
        ]),
      };
      const onMissing = python
        ? [{ condition: missing, value: absent, error: 'KeyError' }]
        : inherited(missing, standard!.term!);
      return [own, ...onMissing, custom];
    }
    const keys = Object.keys(base.fields!);
    if (typeof index.constant === 'string' && Object.hasOwn(base.fields!, index.constant))
      return [{ condition: 'true', value: depend(base.fields![index.constant], [base, index]) }];
    const own = keys.map((k) => ({
      condition: sameKey(index, literal(k)).term!,
      value: depend(base.fields![k], [base, index]),
    }));
    const missing = own.length ? '(not (or ' + own.map((x) => x.condition).join(' ') + '))' : 'true';
    return [...own, ...inherited(missing, base.nullPrototype ? 'false' : 'true')];
  }
  if (!python && base.fields && typeof index.constant === 'string')
    return [{ condition: 'true', value: depend(field(base, index.constant), [index]) }];
  if (python && base.pythonMatch && index.sort === 'Int' && index.term) {
    const choices = base.pythonMatch.map((v,i) => ({condition:`(= ${index.term} ${i})`,value:depend(v,[base,index])}));
    const outside = `(or (< ${index.term} 0) (>= ${index.term} ${choices.length}))`;
    return [...choices, {condition:outside, value:gap('Unmatched regex group'), error:'IndexError'}];
  }
  if (python && base.type?.kind === 'Map' && base.entries && typeof index.constant === 'string' &&
      base.entries.every(e=>typeof e.key.constant==='string' && !e.deleted)) {
    const v = [...base.entries].reverse().find(e=>e.key.constant===index.constant)?.value;
    return [{ condition:'true', value:v ?? {type:{kind:'Null'},deps:[]}, error:v ? undefined : 'KeyError' }];
  }
  if (python && base.items && base.plain) {
    if (index.sort === 'Bool' && index.term)
      return indexCases(base, { ...index, sort: 'Int', term: `(ite ${index.term} 1 0)`, constant: undefined }, true);
    if (index.sort === 'Float64' || index.sort === 'String' || index.type?.kind === 'Null')
      return [{condition:'true', value:{type:{kind:'Null'},deps:dependencies([base,index])}, error:'TypeError'}];
  }
  if (
    !base.items ||
    !index.term ||
    (python ? index.sort !== 'Int' : index.sort !== 'Float64' && index.sort !== 'Int')
  )
    return;
  const fixed = index.sort === 'Int' && /^\d+$/.test(index.term) ? Number(index.term) :
    index.sort === 'Int' && /^\(- \d+\)$/.test(index.term) ? -Number(index.term.slice(3,-1)) : index.constant;
  if (typeof fixed === 'number' && Number.isSafeInteger(fixed)) {
    const n=python && fixed<0 ? base.items.length+fixed : fixed;
    const hit=base.items[n];
    return [{condition:'true',value:hit ? depend({...hit,hole:false},[base,index]) :
      {type:{kind:'Undefined'},deps:dependencies([base,index])},error:!hit && python?'IndexError':undefined}];
  }
  const items = base.items;
  const match = (n: number) =>
    index.sort === 'Float64'
      ? `(fp.eq ${index.term} ${floating(n).term})`
      : `(= ${index.term} ${integer(String(n)).term})`;
  const cases = items.map((v, i) => ({
    condition: python ? `(or ${match(i)} ${match(i - items.length)})` : match(i),
    value: depend({ ...v, hole: false }, [base, index]),
  }));
  const outside = cases.length ? '(not (or ' + cases.map((c) => c.condition).join(' ') + '))' : 'true';
  return [
    ...cases,
    {
      condition: outside,
      value: { type: { kind: 'Undefined' }, deps: dependencies([base, index]) },
      error: python ? 'IndexError' : undefined,
    },
  ];
}

export function iterationValues(base: Value): Value {
  if (base.iterableItems) return { items: base.iterableItems, deps: base.deps };
  if (base.gap) return base;
  if (base.items) return { items: base.items.map(item => item.hole ? { ...item, hole: false } : item), deps: base.deps };
  if (base.sequenceLength || base.setSize) return { sequenceLength: base.sequenceLength ?? base.setSize, deps: base.deps };
  if (base.entries) {
    const entries: {key: Value; value: Value}[] = [];
    for (const entry of base.entries) {
      const matches = entries.map(prior => sameKey(prior.key, entry.key).term);
      if (matches.some(m => m !== 'true' && m !== 'false')) {
        return { sequenceLength: collectionSize(base), deps: base.deps };
      }
      const i = matches.indexOf('true');
      if (entry.deleted) { if (i >= 0) entries.splice(i,1); }
      else if (i >= 0) entries[i] = entry;
      else entries.push(entry);
    }
    return { items: entries.map(e => base.type?.kind === 'Set' ? e.key : { type: {kind:'Seq', items:[]}, items:[e.key,e.value], deps: base.deps }), deps: base.deps };
  }
  if (typeof base.constant === 'string') return { items: Array.from(base.constant, literal), deps: base.deps };
  return gap('Iteration needs a modeled iterable', [base]);
}

function dictionary(e: Expr, evaluate: (e: Expr) => Value): Value {
  const entries = new Map<string, {key: Value; value: Value}>();
  const deps: Value[] = [];
  for (const init of e.args) {
    const v = evaluate(init.args[0]);
    if (v.gap) return v;
    deps.push(v);
    if (init.op === 'fieldInit') entries.set(String(init.value), {key: literal(String(init.value)), value: v});
    else if (init.op === 'dictSpread' && v.entries && v.type?.kind === 'Map') {
      for (const entry of v.entries) {
        if (typeof entry.key.constant !== 'string' || entry.deleted) return gap('Dictionary spread needs known keys');
        entries.set(entry.key.constant,entry);
      }
    } else return gap('Dictionary spread needs a known mapping');
  }
  return { type:{kind:'Map',items:[]}, entries:[...entries.values()], reference:{fresh:true}, deps:dependencies(deps) };
}

export function materialize(base: Value, python: boolean): Value {
  if (python && base.type?.kind === 'Map') {
    if (!base.entries || base.entries.some(e => typeof e.key.constant !== 'string' || e.deleted))
      return gap('Dictionary iteration needs known keys', [base]);
    return { items: [...new Map(base.entries.map(e => [e.key.constant,e.key])).values()], deps:base.deps };
  }
  return iterationValues(base);
}

export function evalExpr(
  e: Expr,
  env: Map<string, Value>,
  old: Map<string, Value>,
  hooks: Hooks,
): Value {
  const evaluate = (expr: Expr) => {
    const operand = evalExpr(expr, env, old, hooks);
    if (operand.alternatives) {
      const selected = operand.alternatives.find(({condition}) => hooks.when?.includes(condition) || hooks.pathConditions?.includes(condition));
      if (selected) return depend(selected.value, [operand]);
      const feasible = operand.alternatives.filter(({condition}) =>
        !hooks.when?.includes(`(not ${condition})`) && !hooks.pathConditions?.includes(`(not ${condition})`));
      if (feasible.length === 1) return depend(feasible[0].value, [operand]);
    }
    return operand;
  };
  const guarded = (expr: Expr, condition: string) =>
    evalExpr(expr, env, old, { ...hooks, when: [...(hooks.when ?? []), condition] });
  const { op, args, value } = e;
  switch (op) {
    case 'compareChain':
      return evaluate(expandComparison(e));
    case 'bindValue': {
      const binding = evaluate(args[0]);
      if (binding.gap) return binding;
      const frame = new Map(env);
      frame.set(String(value), binding);
      return evalExpr(args[1], frame, old, hooks);
    }
    case 'constantTable':
      return evaluate(args[0]);
    case 'moduleTable': {
      const name = e.loc.file + '::' + value;
      const reason = 'Module table may have changed since initialization: ' + name;
      if (!hooks.moduleState || !hooks.onGap) return gap(reason);
      const state = hooks.moduleState(name);
      hooks.onGap(reason, [...(hooks.when ?? []), `(not ${state.term})`], e.loc);
      return evaluate(args[0]);
    }
    case 'var':
      return typeof value === 'string' ? readPath(env, value) : gap('Missing variable name');
    case 'int':
      return integer(String(value));
    case 'bool':
      return typeof value === 'boolean' ? literal(value) : gap('Invalid boolean literal');
    case 'str':
      if (e.codePoints) return gap('Adjacent Python surrogate code points need a distinct string representation');
      return typeof value === 'string' ? literal(value) : gap('Invalid string literal');
    case 'regex': {
      const operands = args.map(evaluate);
      const [input,replacement] = operands;
      const python = hooks.language === 'python';
      if (!e.regex) return gap('Missing regular expression descriptor');
      if (input?.sort === 'String' && input.term && (typeof input.constant !== 'string' || input.constant.length > 64) && !e.regex.flags &&
          e.regex.method === (python ? 'search' : 'test')) {
        const suffixes = finiteSuffixes(e.regex.pattern);
        if (suffixes?.length) {
          const choices = suffixes.sort((a,b) => a.length-b.length).map(suffix => {
            const end = (s: string) => scalar('Bool', `(str.suffixof ${literal(s).term} ${input.term})`, operands);
            return { suffix: literal(suffix), matches: python ? fold('or', [end(suffix), end(suffix+'\n')]) : end(suffix) };
          });
          const found = fold('or', choices.map(choice => choice.matches));
          if (!python) return found;
          // re.search picks the earliest start. With literal suffixes and no
          // captures this is the longest matching suffix, including before a final LF.
          const group = choices.reduce((v, c) => selectValue(c.matches, c.suffix, v), literal(''));
          return selectValue(found, {pythonMatch:[group], deps:input.deps}, {type:{kind:'Null'}, deps:[]});
        }
      }
      if (typeof input?.constant !== 'string' || (replacement && typeof replacement.constant !== 'string'))
        return gap('Regular expression needs concrete string operands',operands);
      const answer = matchRegex(e.regex,input.constant,String(replacement?.constant ?? ''),python);
      if ('error' in answer) return gap(answer.error,operands);
      const convert = (part: typeof answer.value, nested = false): Value => {
        if (part === null) return {type:{kind:python || !nested ? 'Null' : 'Undefined'},deps:[]};
        if (!Array.isArray(part)) return literal(part);
        const items = part.map(p => convert(p,true));
        return {type:{kind:'Seq',items:[],pythonList:python && !nested},items,deps:[]};
      };
      const result = convert(answer.value);
      return depend(python && answer.match && result.items ? {pythonMatch:result.items,deps:[]} : result,operands);
    }
    case 'sequenceSlice': {
      const seq = evaluate(args[0]);
      const bounds = args.slice(1).map(evaluate);
      const python = hooks.language === 'python';
      const indexes: (number | undefined)[] = [];
      for (const bound of bounds) {
        if (bound.type?.kind === 'Null') indexes.push(python ? undefined : 0);
        else if (!python && bound.type?.kind === 'Undefined') indexes.push(undefined);
        else if (typeof bound.constant === 'number' && Number.isSafeInteger(bound.constant)) indexes.push(bound.constant);
        else if (bound.sort === 'Int' && /^\d+$/.test(bound.term ?? '')) indexes.push(Number(bound.term));
        else if (bound.sort === 'Int' && /^\(- \d+\)$/.test(bound.term ?? '')) indexes.push(-Number(bound.term!.slice(3,-1)));
        else return gap('Slicing requires concrete integer bounds',[seq,...bounds]);
      }
      if (python && typeof seq.constant === 'string')
        return depend(literal(Array.from(seq.constant).slice(...indexes).join('')),[seq,...bounds]);
      if (seq.splitSource && (indexes[0]??0)>=0 && indexes[1]===undefined) {
        const start=indexes[0]??0, n=seq.sequenceLength!.term;
        return {...seq,arrayIdentity:[],sequenceOffset:(seq.sequenceOffset??0)+start,
          sequenceLength:scalar('Int',`(ite (< ${n} ${start}) 0 (- ${n} ${start}))`,[seq])};
      }
      if (!seq.items) return gap('Slicing requires a known sequence',[seq,...bounds]);
      const items = seq.items.slice(...indexes);
      const type: Type = {kind:'Seq',items:seq.type?.kind === 'Seq' ? seq.type.items : [],
        pythonList:python && seq.type?.kind === 'Seq' && seq.type.pythonList, length:items.length};
      return { type, plain:seq.plain, items, deps:dependencies([seq,...bounds]) };
    }
    case 'optionalIndex': {
      const seq = evaluate(args[0]);
      if (seq.gap) return seq;
      if (seq.type?.kind === 'Null' || seq.type?.kind === 'Undefined') return {type:{kind:'Undefined'},deps:seq.deps};
      const key = evaluate(args[1]).constant;
      if (typeof key !== 'number' || !seq.items) return gap('Optional indexing needs a concrete array index',[seq]);
      return depend(seq.items[key] ?? {type:{kind:'Undefined'},deps:[]},[seq]);
    }
    case 'toInteger':
      return toInteger(evaluate(args[0]), hooks, e.loc);
    case 'numberFromString':
      // Compatibility with earlier Python IR that used this op for int().
      if (hooks.language === 'python') return toInteger(evaluate(args[0]), hooks, e.loc);
      return observeChoices(evaluate(args[0]), (v, when) => toFloat(v, { ...hooks, when }, e.loc), hooks.when);
    case 'toFloat':
      return observeChoices(evaluate(args[0]), (v, when) => toFloat(v, { ...hooks, when }, e.loc), hooks.when);
    case 'unsupported':
      return gap(String(value ?? 'Unsupported expression'));
    case 'field': {
      if (args.length !== 1 || typeof value !== 'string') return gap('Invalid field selector');
      const base = evaluate(args[0]);
      if (value === 'size' && base.mapCardinality) {
        const {ordinary,length} = base.mapCardinality();
        return ordinaryMapping(ordinary.term!, 'Map size may invoke a custom getter or proxy trap', hooks, e.loc) ??
          { ...scalar('Float64', `((_ to_fp 11 53) RNE (to_real ${length.term}))`, [base,length]), roundedInteger:length };
      }
      if (hooks.language === 'python' && (base.type?.kind === 'Seq' || base.sort === 'String' || base.type?.kind === 'Set'))
        return gap('Unsupported Python sequence attribute ' + value);
      if (base.bytesLength && hooks.language === 'typescript' && (value === 'length' || value === 'byteLength')) {
        const size = base.bytesLength;
        return { ...scalar('Float64', `((_ to_fp 11 53) RNE (to_real ${size.term}))`, [base]), integerLength: size };
      }
      return field(base, value);
    }
    case 'old':
      return args.length === 1
        ? evalExpr(args[0], old, old, hooks)
        : gap('Invalid entry snapshot expression');
    case 'fromIterable': {
      const sequence = evaluate(args[0]);
      if (e.type?.kind === 'Set' && sequence.distinctCount)
        return { type: e.type, setSize: sequence.distinctCount(), setSource: sequence, deps: sequence.deps };
      if (e.type?.kind === 'Map' && sequence.type?.kind === 'Map' && sequence.entries)
        return {type:e.type,entries:[...sequence.entries],deps:sequence.deps};
      if (!sequence.items) return gap(sequence.gap ?? 'Collection constructor requires a finite sequence');
      if (hooks.language === 'python' && !sequence.items.every(item => item.sort && ['Bool', 'String', 'Int'].includes(item.sort) && item.sort === sequence.items![0].sort))
        return gap('Python set requires modeled hashable elements of a common type');
      const entries = [];
      for (const item of sequence.items) {
        const key = e.type?.kind === 'Set' ? item : item.items?.[0];
        const value = e.type?.kind === 'Set' ? item : item.items?.[1];
        if (!key?.sort || !value || !(value.sort || value.fields || value.items || value.entries || ['Undefined','Null'].includes(value.type?.kind ?? ''))) return gap('Unmodeled collection entry');
        entries.push({ key, value });
      }
      return { type: e.type, entries, deps: sequence.deps };
    }
    case 'emptyMap':
    case 'emptySet':
      return { type: e.type, entries: [], deps: [] };
    case 'float':
      return floating(Number(value));
    case 'null':
      return { type: { kind: 'Null' }, deps: [] };
    case 'hole':
      return { type: { kind: 'Undefined' }, hole: true, deps: [] };
    case 'undefined':
      return { type: { kind: 'Undefined' }, deps: [] };
    case 'sliceRest': {
      const seq = evaluate(args[0]);
      const [start,tail = 0] = String(value).split(',').map(Number);
      const type: Type = {kind:'Seq',items:seq.type?.kind==='Seq'?seq.type.items:[],pythonList:hooks.language === 'python'};
      if (seq.items) return {type,plain:true,items:seq.items.slice(start,tail?-tail:undefined),deps:seq.deps};
      if (!seq.sequenceLength) return gap(seq.gap ?? 'Rest binding needs a sequence length');
      const n = seq.sequenceLength.term, consumed = start+tail;
      return {type,plain:true,arrayIdentity:[],sequenceLookup:seq.sequenceLookup,sequenceOffset:(seq.sequenceOffset??0)+start,
        splitSource:seq.splitSource && {...seq.splitSource,trimmed:seq.splitSource.trimmed || tail>0},
        sequenceLength:scalar('Int',`(ite (< ${n} ${consumed}) 0 (- ${n} ${consumed}))`,[seq]),deps:seq.deps};
    }
    case 'objectRest': {
      const base = evaluate(args[0]);
      if (!base.fields || !base.plain || base.type?.kind !== 'Record') return gap(base.gap ?? 'Object rest needs known enumerable fields');
      const excluded = new Set(args.slice(1).map(a=>String(a.value)));
      const fields = Object.fromEntries(Object.entries(base.fields).filter(([k])=>!excluded.has(k)));
      return { type:{...base.type,mutable:true,fields:Object.fromEntries(Object.entries(base.type.fields).filter(([k])=>!excluded.has(k)))}, plain:true, fields, deps:base.deps };
    }
    case 'encodeText':
      return encodedValue(e, args.map(evaluate), hooks);
    case 'byteLength':
      // Bytes and lists have different type and indexing semantics. Expose only len().
      return {type:{kind:'Unknown'}, bytesLength:integer(String(value)),deps:[]};
    case 'pyEnumerate':
    case 'iteratorView':
    case 'reverseCopy': {
      const base = evaluate(args[0]);
      if (base.gap) return base;
      const python = hooks.language === 'python';
      if (op === 'reverseCopy' && !base.items) return gap('Reversal requires a known sequence', [base]);
      const data = materialize(base, python);
      if (!data.items) return gap(data.gap ?? 'Iterator needs known elements', [base]);
      const items = op === 'reverseCopy' ? [...data.items].reverse() : data.items.map((item,i) => {
        const pair = base.type?.kind === 'Map' && !python ? item.items :
          [base.type?.kind === 'Set' ? item : python ? integer(String(i)) : floating(i), item];
        if (!pair) return gap('Map iterator requires modeled entries');
        return value === 'keys' ? pair[0] : value === 'values' ? pair[1] : {type:{kind:'Seq',items:[]} as Type,items:pair,deps:item.deps};
      });
      return {type:{kind:'Seq',items:[]},items,viewOf:base,deps:base.deps};
    }
    case 'spread':
    case 'arrayFrom': {
      const source = evaluate(args[0]);
      if (source.splitSource) return {...source,arrayIdentity:[]};
      if (source.sequenceLookup && !source.items) {
        const reason='Copying a sequence may invoke custom iteration or indexed access';
        if (!hooks.onGap) return gap(reason,[source]);
        hooks.onGap(reason,[...(hooks.when??[]),`(not ${source.sequenceLookup.ordinary().term})`],e.loc);
        return {type:{kind:'Seq',items:source.type?.kind==='Seq'?source.type.items:[],pythonList:hooks.language==='python'},
          sequenceLength:source.sequenceLength,sequenceLookup:source.sequenceLookup,sequenceOffset:source.sequenceOffset,
          plain:true,deps:source.deps};
      }
      const seq = materialize(source, hooks.language === 'python');
      return { ...seq, type: {kind:'Seq',items:[],pythonList:hooks.language === 'python'}, plain:true };
    }
    case 'sequence': {
      const elements = args.map(evaluate);
      const failed = elements.find(v => v.gap);
      if (failed) return failed;
      if (elements.some((v,i) => args[i].op === 'spread' && !v.items)) {
        const lengths = elements.map((v,i) => args[i].op === 'spread' ? v.sequenceLength ?? integer(String(v.items!.length)) : integer('1'));
        const bad = lengths.find(x => !x.term);
        if (bad) return bad;
        const total = scalar('Int', '(+ ' + lengths.map(x=>x.term).join(' ') + ')', elements);
        if (hooks.language === 'typescript' && args.length > 1) {
          if (!hooks.onGap) return gap('Array spread may exceed the maximum array length', elements);
          hooks.onGap('Array spread may exceed the maximum array length', [...(hooks.when ?? []), `(> ${total.term} 4294967295)`], e.loc);
        }
        return { type: e.type ?? {kind:'Seq',items:[]}, sequenceLength: total, deps: total.deps };
      }
      const items = elements.flatMap((v,i) => args[i].op === 'spread' ? v.items! : [v]);
      return (
        items.find((x) => x.gap) ?? {
          type: e.type ?? { kind: 'Seq', items: [] },
          items,
          plain: true,
          deps: dependencies(items),
        }
      );
    }
    case 'toString':
      return args.length ? stringValue(evaluate(args[0]), hooks.language === 'python', hooks, e.loc) : literal('');
    case 'template': {
      const parts = args.map(a => stringValue(evaluate(a), hooks.language === 'python', hooks, a.loc));
      if (!parts.length) return literal('');
      if (parts.length === 1 && parts[0].sort === 'String') return parts[0];
      return (
        parts.find((x) => x.gap) ??
        (parts.every((x) => x.sort === 'String' && x.term)
          ? scalar('String', `(str.++ ${parts.map((x) => x.term).join(' ')})`, parts)
          : gap('Unmodeled template conversion', parts))
      );
    }
    case 'index': {
      const base = evaluate(args[0]);
      if (base.gap) return base;
      if (base.foldState) {
        const index=evaluate(args[1]);
        return observeChoices({deps:base.deps,alternatives:unfold(base.foldState)}, branch=>{
          const parts=indexCases(branch,index,hooks.language==='python');
          const option=parts?.find(o=>!o.error && (o.condition==='true' || hooks.pathTruth?.(o.condition)));
          return option?.value ?? gap('Fold subtree subscription needs a defined index',[base,index]);
        });
      }
      if (base.splitSource) {
        const options=splitIndex(base,evaluate(args[1]),hooks.language==='python');
        const choice=options?.find(o=>!o.error && (o.condition==='true' || hooks.pathConditions?.includes(o.condition) || hooks.pathTruth?.(o.condition)));
        if (choice) return choice.value;
      }
      if ((base.stringLookup || (base.sequenceLookup && !base.items)) && hooks.pathConditions) {
        const options = indexCases(base,evaluate(args[1]),hooks.language==='python');
        const selected = options?.find(o=>!o.error && (hooks.pathConditions!.includes(o.condition) || hooks.pathTruth?.(o.condition)));
        if (selected) return selected.value;
      }
      const n = args[1];
      // Contracts use the same known-key lookup as executable expressions.
      // A missing key or conditional lookup cannot supply a total contract term.
      if ((base.entries || base.plain && base.fields) && evaluate(n).sort === 'String') {
        const choices = indexCases(base, evaluate(n), e.value === 'python');
        if (choices?.length === 1 && choices[0].condition === 'true') {
          const [choice] = choices;
          return choice.error ? gap('Dictionary subscription may raise ' + choice.error, [base])
            : depend(choice.value, [base]);
        }
      }
      const index = ['int', 'float'].includes(n.op)
        ? Number(n.value)
        : n.op === 'neg' && ['int', 'float'].includes(n.args[0]?.op)
          ? -Number(n.args[0].value)
          : NaN;
      if (e.value === 'python' && (n.op === 'float' || (n.op === 'neg' && n.args[0]?.op === 'float')))
        return gap('Python list index requires an integer');
      if (base.items && Number.isSafeInteger(index)) {
        const i = e.value === 'python' && index < 0 ? base.items.length + index : index;
        if (i >= 0 && i < base.items.length) return depend({ ...base.items[i], hole: false }, [base]);
        return e.value === 'python'
          ? gap('Python sequence index outside modeled range')
          : { type: { kind: 'Undefined' }, deps: base.deps };
      }
      if (e.value === 'python' && base.fields)
        return gap('Python record subscription requires an item protocol');
      if (base.fields && n.op === 'str') return field(base, String(n.value));
      return gap('Index needs a known sequence shape and index or record key');
    }
    case 'coalesce':
    case 'defaultValue':
      return observeChoices(evaluate(args[0]), (left, when) => {
        if (left.gap) return left;
        if (!left.type || left.type.kind === 'NonNumber') return gap('Nullish operand needs runtime narrowing', [left]);
        if (left.type.kind === 'Undefined' || (op === 'coalesce' && left.type.kind === 'Null'))
          return evalExpr(args[1], env, old, {...hooks, when});
        return left;
      }, hooks.when);
    case 'tsKind':
    case 'astIs':
    case 'nodeIs': {
      const test = astKindTest(e);
      const node = evaluate(args[0]);
      const type = node.type;
      if (!test) return gap('Missing AST predicate');
      if (test.language === 'python') {
        if (type?.kind !== 'Record' || !type.astClass) return gap(node.gap ?? 'Python AST shape unavailable');
        if (type.astClass === 'Other' && !test.classes.every(c => type.excludedAstClasses?.includes(c)))
          return gap('Python AST class needs refinement');
        return depend(literal(test.classes.includes(type.astClass)),[node]);
      }
      if (type?.kind === 'Record') {
        if (typeof type.syntaxKind === 'number') return depend(literal(test.kinds.includes(type.syntaxKind)),[node]);
        if (type.syntaxKind === 'other') {
          if (test.kinds.every(k => type.excludedKinds?.includes(k))) return depend(literal(false),[node]);
          const tag = node.fields?.kind;
          if (tag?.term) return fold('or',test.kinds.map(k => sameKey(tag,floating(k))));
        }
      }
      return gap('Compiler node kind needs refinement',[node]);
    }
    case 'sha256Hex': {
      const input=evaluate(args[0]);
      if (input.gap) return input;
      const data = hooks.language === 'python' ? input.bytes : input.constant;
      if (!(data instanceof Uint8Array) && typeof data !== 'string')
        return gap('SHA-256 needs concrete input bytes or text',[input]);
      return depend(literal(createHash('sha256').update(data).digest('hex')),[input]);
    }
    case 'pathParent': {
      const input=evaluate(args[0]);
      if (input.gap) return input;
      if (typeof input.constant !== 'string') return gap('Lexical parent needs a concrete path',[input]);
      const parent=nativeParent(input.constant,hooks.language==='python');
      return parent===undefined ? gap('Lexical parent could not be evaluated',[input]) : depend(literal(parent),[input]);
    }
    case 'compilerEnum': {
      const [name,member] = String(value).split('.');
      const n = compilerEnumValue(name,member);
      return n === undefined ? gap('Unsupported TypeScript compiler enum member '+value) : floating(n);
    }
    case 'parseAst': {
      const source = evaluate(args[0]);
      if (source.gap) return source;
      if (typeof source.constant !== 'string') return gap('ast.parse needs concrete source text',[source]);
      const tree = parsePythonAst(source.constant,e.parseOptions ?? {});
      if (!tree) return gap('ast.parse raised an error or exceeded the bounded AST model',[source]);
      return depend(parsedValue(tree),[source]);
    }
    case 'astClassName': {
      const node = evaluate(args[0]);
      if (node.type?.kind === 'Record' && node.type.astClass && node.type.astClass !== 'Other')
        return depend(literal(node.type.astClass),[node]);
      return gap(node.gap ?? 'Python AST class name needs a concrete node class',[node]);
    }
    case 'checkTextConversion': {
      const input = evaluate(args[0]);
      if (input.gap) return input;
      if (input.type?.kind === 'RuntimeTag' && input.type.tag === 'symbol' && value !== 'explicit') {
        hooks.onRaise?.('TypeError', hooks.when ?? [], e.loc);
        return gap('Implicit symbol conversion raises TypeError', [input]);
      }
      const python = hooks.language === 'python';
      if (input.sort === 'Int' && python) {
        const text = stringValue(input, true, hooks, e.loc);
        if (text.gap) return text;
      } else if (!input.sort && !['Null', 'Undefined'].includes(input.type?.kind ?? '') &&
          !(input.type?.kind === 'RuntimeTag' && input.type.tag === 'symbol' && !python))
        return gap('Text conversion may invoke a user-defined conversion method', [input]);
      return { type: { kind: 'Undefined' }, deps: input.deps };
    }
    case 'isInteger':
    case 'safeInteger': {
      const x = evaluate(args[0]);
      if (x.gap) return x;
      if (x.alternatives) return gap('Optional numeric value needs runtime narrowing');
      if (x.sort !== 'Float64') return literal(false);
      if (op === 'isInteger') return scalar('Bool', `(and (not (fp.isInfinite ${x.term})) (fp.eq ${x.term} (fp.roundToIntegral RTZ ${x.term})))`, [x]);
      return scalar(
        'Bool',
        `(and (fp.leq (fp.abs ${x.term}) ${floating(Number.MAX_SAFE_INTEGER).term}) (fp.eq ${x.term} (fp.roundToIntegral RTZ ${x.term})))`,
        [x],
      );
    }
    case 'isCallable': {
      return observeChoices(evaluate(args[0]), item => {
        if (item.closure || item.type?.kind === 'RuntimeTag' && item.type.tag === 'function')
          return depend(literal(true), [item]);
        if (hooks.language === 'python') {
          if (item.type?.kind === 'Null' || item.constant !== undefined || item.plain)
            return depend(literal(false), [item]);
          return gap(item.gap ?? 'Python callable needs a known function or a built-in value', [item]);
        }
        const tag = runtimeTest('typeof', undefined, item);
        return binary({ ...e, op: '==' }, tag, literal('function'), hooks);
      });
    }
    case 'typeof':
    case 'isArray':
    case 'pyIs': {
      const x = evaluate(args[0]);
      return runtimeTest(op, value, x);
    }
    case 'optionalField': {
      const base = evaluate(args[0]);
      return observeChoices(base, member =>
        !member.gap && ['Null', 'Undefined'].includes(member.type?.kind ?? '')
          ? { type: { kind: 'Undefined' }, deps: member.deps } : field(member, String(value)));
    }
    case 'method':
      return collectionMethod(e, env, old, hooks);
    case 'objectKeys': {
      const x = evaluate(args[0]);
      const keys =
        x.plain && x.fields
          ? Object.keys(x.fields)
          : x.plain && x.items
            ? x.items.flatMap((item, i) => (item.hole ? [] : [String(i)]))
            : undefined;
      if (keys)
        return { type: { kind: 'Seq', items: [{ kind: 'String' }] }, items: keys.map(literal), deps: x.deps };
      const type: Type = { kind: 'Seq', items: [{ kind: 'String' }] };

      if (x.ownKeyCount && x.runtimeKind && hooks.onGap) {
        const tag = x.runtimeKind();
        const { ordinary, length } = x.ownKeyCount();
        const modeled = `(and (= ${tag.term} "object") ${ordinary.term})`;
        hooks.onGap('Object.keys outside the ordinary object model (including proxy traps)', [
          ...(hooks.when ?? []),
          `(not ${modeled})`,
        ], e.loc);
        return { type, sequenceLength: length, deps: x.deps };
      }
      const reason = 'Object.keys requires known own enumerable keys';
      if (!hooks.onGap) return gap(x.runtimeKind ? reason : (x.gap ?? reason), [x]);
      // Placeholder is used only outside the reported (and subsequently excluded) path.
      hooks.onGap(x.runtimeKind ? reason : (x.gap ?? reason), hooks.when ?? [], e.loc);
      return { type: { kind: 'Seq', items: [{ kind: 'String' }] }, items: [], deps: x.deps };
    }
    case 'truth':
      return truth(evaluate(args[0]), hooks.language === 'python');
    case 'dict':
      return dictionary(e, evaluate);
    case 'dictFromKeys':
    case 'dictFrom':
    case 'objectFromEntries': {
      const source = evaluate(args[0]);
      if (op === 'dictFrom' && source.type?.kind === 'Map' && source.entries)
        return { ...source, entries: [...source.entries], reference:{fresh:true} };
      const seq = materialize(source, op === 'dictFromKeys');
      if (!seq.items) return gap(seq.gap ?? 'Mapping construction needs known entries');
      const defaultValue = args[1] ? evaluate(args[1]) : {type:{kind:'Null'} as Type, deps:[]};
      if (defaultValue.gap) return defaultValue;
      const entries = new Map<string,{key:Value;value:Value}>();
      for (const item of seq.items) {
        const key = op === 'dictFromKeys' ? item : item.items?.[0];
        const value = op === 'dictFromKeys' ? defaultValue : item.items?.[1];
        if (typeof key?.constant !== 'string' || !value ||
            (op === 'dictFrom' && item.items?.length !== 2)) return gap('Mapping construction needs known string keys and pairs');
        entries.set(key.constant,{key,value});
      }
      if (op === 'objectFromEntries') {
        const fields = Object.fromEntries([...entries].map(([k,e]) => [k,e.value]));
        return {type:{kind:'Record',mutable:true,fields:Object.fromEntries([...entries].map(([k,e])=>[k,e.value.type ?? {kind:'Unknown'}]))}, fields, plain:true, deps: source.deps};
      }
      return { type:{kind:'Map',items:[]}, entries:[...entries.values()], deps: dependencies([source,defaultValue]) };
    }
    case 'pyDictGet':
    case 'pyDictKeys':
    case 'pyDictValues':
    case 'pyDictItems': {
      const d = evaluate(args[0]);
      if (op === 'pyDictGet' && d.stringLookup && args.length >= 2 && args.length <= 3) {
        const key = evaluate(args[1]);
        const fallback = args[2] ? evaluate(args[2]) : {type:{kind:'Null'} as Type, deps:[]};
        if (fallback.gap) return fallback;
        return mappingRead(d,key,fallback,hooks,e.loc);
      }
      if (d.type?.kind !== 'Map' || !d.entries) return gap(d.gap ?? 'Dictionary needs modeled entries');
      if (op === 'pyDictGet') {
        const key = args[1] && evaluate(args[1]);
        const fallback = args[2] ? evaluate(args[2]) : {type:{kind:'Null'} as Type, deps:[]};
        if (fallback.gap) return fallback;
        if (args.length > 3 || typeof key?.constant !== 'string') return gap('Dictionary lookup needs a known string key');
        return depend([...d.entries].reverse().find(entry=>entry.key.constant === key.constant)?.value ?? fallback,[d,key]);
      }
      const pairs = iterationValues(d);
      if (!pairs.items) return gap('Dictionary view needs known keys');
      return { viewOf:d, iterableItems:pairs.items.map(v=>op === 'pyDictKeys' ? v.items![0] : op === 'pyDictValues' ? v.items![1] : v), deps:d.deps };
    }
    case 'objectEntries':
    case 'objectValues': {
      const base = evaluate(args[0]);
      if (!base.plain || !base.fields) return gap(base.gap ?? 'Object enumeration requires known own fields');
      const items = Object.entries(base.fields).map(([k,v])=>op === 'objectValues' ? v : {type:{kind:'Seq',items:[]} as Type, items:[literal(k),v],deps:v.deps});
      return { type:{kind:'Seq',items:[]}, items, deps: base.deps, plain:true };
    }
    case 'createObject': {
      const proto = evaluate(args[0]);
      return proto.type?.kind === 'Null' ? {type:{kind:'Record',mutable:true,fields:{}}, fields:{}, plain:true, nullPrototype:true, deps:proto.deps} : gap('Object.create requires a modeled prototype');
    }
    case 'hasOwn':
    case 'hasProperty': {
      const [a,b] = args.map(evaluate);
      const base = op === 'hasOwn' ? a : b, key = op === 'hasOwn' ? b : a;
      if (!base.plain || !base.fields || typeof key.constant !== 'string') return gap(base.gap ?? key.gap ?? 'Property check needs a known object and key');
      return depend(literal(Object.hasOwn(base.fields,key.constant) || (op === 'hasProperty' && !base.nullPrototype && key.constant in Object.prototype)),[base,key]);
    }
    case 'contains':
    case 'notContains': {
      const [key,base] = args.map(evaluate);
      let match: Value;
      if (base.sort === 'String' && key.sort === 'String') match = scalar('Bool', `(str.contains ${base.term} ${key.term})`,[base,key]);
      else if (hooks.language === 'python' && base.stringLookup) match = mappingRead(base,key,undefined,hooks,e.loc);
      else {
        const items = base.entries ? base.entries.map(e=>e.key) : base.items;
        if (!items || items.some(v => !v.sort || (v.sort !== key.sort && !(v.sort === 'String' || key.sort === 'String')) || v.sort === 'Float64'))
          return gap(base.gap ?? key.gap ?? 'Python membership requires modeled equality and hashing');
        match = fold('or',items.map(v => sameKey(v,key)));
      }
      return op === 'contains' || !match.term ? match : scalar('Bool',`(not ${match.term})`,[match]);
    }
    case 'jsonStringify':
      return serializeJson(e, args.map(evaluate), hooks);
    case 'ordinarySequence': {
      const seq = evaluate(args[0]);
      if (seq.sequenceLookup) return seq.sequenceLookup.ordinary();
      return seq.plain && seq.type?.kind === 'Seq' ? depend(literal(true), [seq])
        : gap('Ordinary sequence access is not established', [seq]);
    }
    case 'pyKeyCount':
    case 'len': {
      const x = evaluate(args[0]);
      if (op === 'len' && x.bytesLength) return x.bytesLength;
      if (op === 'len' && typeof x.constant === 'string') return depend(integer(String(Array.from(x.constant).length)),[x]);
      if (op === 'len' && x.iterableItems) return depend(integer(String(x.iterableItems.length)),[x]);
      if (op === 'len' && x.type?.kind === 'Set') return collectionSize(x);
      if (x.type?.kind === 'Map' && x.ownKeyCount && /^\d+$/.test(String(value))) {
        const { ordinary, length } = x.ownKeyCount();
        const modeled = `(and ${ordinary.term} (<= ${length.term} ${value}))`;
        return ordinaryMapping(modeled, 'Dictionary length outside the built-in dict model (custom keys or length)', hooks, e.loc) ?? length;
      }
      if (
        x.type?.kind === 'Map' &&
        x.entries &&
        x.entries.every((e) => typeof e.key.constant === 'string' && !e.deleted)
      )
        return depend(integer(String(new Set(x.entries.map((e) => e.key.constant)).size)), [x]);
      if (op === 'pyKeyCount') return gap(x.gap ?? 'Dictionary keys need a modeled dictionary');
      return (
        x.sequenceLength ??
        (x.items ? integer(String(x.items.length)) : gap(x.gap ?? 'Unknown sequence length'))
      );
    }
    case 'record':
    case 'update':
      return recordExpr(e, evaluate, hooks.language);
    case 'call': {
      const values = args.map(evaluate);
      const unsupported = values.find((arg) => arg.gap);
      if (unsupported?.gap) return gap(unsupported.gap, values);
      const result = hooks.call?.(e, values, hooks.when ?? []) ?? gap(`Unsupported call ${value}`);
      return depend(result, values);
    }
    case 'not':
    case 'neg': {
      if (args.length !== 1) return gap(`Invalid ${op} expression`);
      const raw = evaluate(args[0]);
      const operand = op === 'not' ? truth(raw, hooks.language === 'python') : raw;
      if (op === 'not' && ['false', 'true'].includes(operand.term ?? ''))
        return literal(operand.term === 'false');
      if (operand.gap) return operand;
      if (op === 'neg' && operand.sort === 'Float64' && typeof operand.constant === 'number')
        return depend(floating(-operand.constant), [operand]);
      if (op === 'neg' && operand.sort === 'Int' && /^\d+$/.test(operand.term ?? ''))
        return depend(integer('-' + operand.term), [operand]);
      if (op === 'neg' && operand.sort === 'Float64')
        return scalar('Float64', `(fp.neg ${operand.term})`, [operand]);
      const sort = op === 'not' ? 'Bool' : 'Int';
      return operand.sort === sort && operand.term
        ? scalar(sort, `(${op === 'not' ? 'not' : '-'} ${operand.term})`, [operand])
        : gap(`Unsupported operand for ${op}`, [operand]);
    }
    case 'and':
    case 'or': {
      if (!args.length) return gap(`Missing operands for ${op}`);
      const first = evaluate(args[0]);
      if (args.length === 1 || first.gap) return first;
      const test = truth(first, hooks.language === 'python');
      if (!test.term) return test;
      const tail = args.length === 2 ? args[1] : { ...e, args: args.slice(1) };
      const takeRight = op === 'and';
      const known = test.term === 'true' || test.term === 'false' ? test.term === 'true' : hooks.pathTruth?.(test.term);
      if (known !== undefined)
        return known === takeRight ? depend(evaluate(tail), [first]) : first;
      const next = guarded(tail, takeRight ? test.term : `(not ${test.term})`);
      if (first.sort === 'Bool' && next.sort === 'Bool') return fold(op, [first, next]);
      return selectValue(test, takeRight ? next : first, takeRight ? first : next);
    }
    case 'ite': {
      if (args.length !== 3) return gap('Invalid conditional expression');
      const guard = truth(evaluate(args[0]), hooks.language === 'python');
      if (!guard.term) return guard;
      if (guard.term === 'true' || guard.term === 'false')
        return depend(evaluate(args[guard.term === 'true' ? 1 : 2]), [guard]);
      return selectValue(guard, guarded(args[1], guard.term), guarded(args[2], `(not ${guard.term})`));
    }
    default:
      return args.length === 2
        ? binary(e, evaluate(args[0]), evaluate(args[1]), hooks)
        : gap(`Unsupported expression ${op}`);
  }
}

function collectionMethod(e: Expr, env: Map<string, Value>, old: Map<string, Value>, hooks: Hooks): Value {
  const [receiver, ...params] = e.args;
  const base = evalExpr(receiver, env, old, hooks);
  if (base.gap) return base;
  const name = String(e.value);
  if (name === 'pyRemoveSuffix' && params.length === 1) {
    const suffix = evalExpr(params[0],env,old,hooks);
    if (typeof base.constant !== 'string' || typeof suffix.constant !== 'string')
      return gap('removesuffix requires concrete strings',[base,suffix]);
    const text = base.constant, end = suffix.constant;
    return depend(literal(end && text.endsWith(end) ? text.slice(0,-end.length) : text),[base,suffix]);
  }
  if (['map', 'flatMap', 'filter', 'every', 'some'].includes(name)) {
    const lambda = params[0];
    if (!base.items || params.length !== 1 || lambda.op !== 'lambda' || (lambda.argNames && lambda.argNames.length !== 1))
      return gap(`Unsupported receiver or callback for ${name}`);
    const results: Value[] = [];
    for (const item of base.items) {
      if (item.hole) {
        if (name === 'map') results.push(item);
        continue;
      }
      const local = new Map(env).set(String(lambda.value), item);
      let partial = false;
      const result = evalExpr(lambda.args[0], local, old, {
        language: hooks.language,
        division: () => {
          partial = true;
        },
      });
      if (partial) return gap('Callback arithmetic requires a definedness proof'); // Only pure callback expressions are admissible.
      if (result.gap || (!['map','flatMap'].includes(name) && result.sort !== 'Bool'))
        return gap(result.gap ?? 'Unsupported callback truth value');
      if (name === 'filter') {
        if (!['true', 'false'].includes(result.term!))
          return gap('Filter requires a resolved predicate for each element');
        if (result.term === 'true') results.push(item);
      } else if (name === 'flatMap') {
        if (result.items) results.push(...result.items.filter(v => !v.hole));
        else if (result.sort || ['Null','Undefined'].includes(result.type?.kind ?? '') || result.plain && result.fields) results.push(result);
        else return gap('flatMap needs a known callback result shape');
      } else results.push(result);
      if ((name === 'some' && result.term === 'true') || (name === 'every' && result.term === 'false')) break;
    }
    if (['filter','map','flatMap'].includes(name))
      return { type: e.type, items: results, deps: dependencies([base, ...results]) };
    return fold(name === 'some' ? 'or' : 'and', results);
  }
  const actual = params.map((x) => evalExpr(x, env, old, hooks));
  const failed = actual.find((x) => x.gap);
  if (failed) return failed;
  if (base.mapCardinality && ['has','get'].includes(name) && actual.length === 1)
    return mappingRead(base,actual[0],name === 'has' ? undefined : {type:{kind:'Undefined'},deps:[]},hooks,e.loc);
  const sequence = name === 'join' && actual.length <= 1 ? base :
    name === 'pyJoin' && actual.length === 1 ? actual[0] : undefined;
  if (sequence?.splitSource) return rejoinSplit(sequence, name === 'pyJoin' ? base :
    !actual[0] || actual[0].type?.kind === 'Undefined' ? literal(',') : actual[0]);
  if (sequence?.sequenceLookup && !sequence.items) {
    const separator = name === 'pyJoin' ? base :
      !actual[0] || actual[0].type?.kind === 'Undefined' ? literal(',') : actual[0];
    const ordinary = sequence.sequenceLookup.ordinary().term!;
    const reason = name === 'pyJoin' ? 'Joining a sequence may invoke a custom Python iterator' :
      'Joining an array may invoke a getter, a proxy trap or a custom join method';
    if (hooks.onGap) hooks.onGap(reason, [...(hooks.when ?? []), `(not ${ordinary})`], e.loc);
    else if (!hooks.pathConditions?.includes(ordinary)) return gap(reason, [sequence]);
    return joinSequence(sequence, separator);
  }
  if (base.sort === 'String') {
    if ((name==='split' || name==='pySplit') && actual.length===1 && typeof actual[0].constant==='string') {
      const sep = actual[0].constant;
      if (name === 'pySplit' && !sep) {
        if (!hooks.onRaise) return gap('Python split with an empty separator raises ValueError');
        hooks.onRaise('ValueError',hooks.when ?? [],e.loc);
        return {type:{kind:'Seq',items:[],pythonList:true},items:[],deps:base.deps};
      }
      if(name==='pySplit' && /[\ud800-\udfff]/u.test(sep))
        return gap('Python split on an isolated surrogate needs Unicode code-point boundaries',[base,...actual]);
      if (typeof base.constant!=='string') return splitSequence(base,sep,name==='pySplit');
    }
    if (['startsWith','endsWith'].includes(name) && actual.length === 1 && actual[0].sort === 'String')
      return scalar('Bool', `(${name === 'startsWith' ? 'str.prefixof' : 'str.suffixof'} ${actual[0].term} ${base.term})`, [base,...actual]);
    if (typeof base.constant === 'string') {
      if (name === 'pyStrip' && !actual.length)
        return depend(literal(base.constant.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu,'')), [base]);
      if (name === 'pyPartition' && actual.length === 1 && typeof actual[0].constant === 'string') {
        const sep = actual[0].constant;
        if (!sep.length) return gap('Python partition with an empty separator raises ValueError');
        const i = base.constant.indexOf(sep);
        const parts = i < 0 ? [base.constant,'',''] : [base.constant.slice(0,i),sep,base.constant.slice(i+sep.length)];
        return {type:{kind:'Seq',items:[{kind:'String'}]},items:parts.map(literal),deps:dependencies([base,...actual])};
      }
      if (name === 'trim' && !actual.length) return depend(literal(base.constant.trim()), [base]);
      if (['split','pySplit'].includes(name) && actual.length === 1 && typeof actual[0].constant === 'string') {
        const sep = actual[0].constant;
        if (name === 'pySplit' && !sep) return gap('Python split with an empty separator raises ValueError');
        return { type: {kind:'Seq',items:[{kind:'String'}],pythonList:name==='pySplit'}, plain:true, items: base.constant.split(sep).map(literal), deps: dependencies([base,...actual]) };
      }
    }
    if (name === 'pyJoin' && actual.length === 1) {
      const items = materialize(actual[0], true);
      if (!items.items) return gap(items.gap ?? 'String join needs known iterable elements');
      if (items.items.some(item => item.sort && item.sort !== 'String' || item.type?.kind === 'Null')) {
        if (!hooks.onRaise) return gap('Python string join raises TypeError on a non-string item', [base,...actual]);
        hooks.onRaise('TypeError',hooks.when ?? [],e.loc);
        return literal('');
      }
      actual[0] = items;
    }
    if (name === 'pyJoin' && actual.length === 1 && actual[0].items?.every(item => item.sort === 'String')) {
      const terms = actual[0].items.flatMap((item,i) => i ? [base.term, item.term] : [item.term]);
      return terms.length ? scalar('String', terms.length === 1 ? terms[0]! : '(str.++ ' + terms.join(' ') + ')', [base,...actual]) : literal('');
    }
  }
  if (name === 'join' && base.items && actual.length <= 1) {
    const sep = !actual[0] || actual[0].type?.kind === 'Undefined' ? literal(',') : actual[0];
    const items = base.items.map(x => x.hole || x.type?.kind === 'Null' || x.type?.kind === 'Undefined' ? literal('') : x);
    if (sep.sort !== 'String' || !sep.term || items.some((x) => x.sort !== 'String' || !x.term))
      return gap('join requires string elements and separator');
    const terms = items.flatMap((x, i) => (i ? [sep.term, x.term] : [x.term]));
    return terms.length
      ? scalar('String', terms.length === 1 ? terms[0]! : `(str.++ ${terms.join(' ')})`, [base, sep])
      : literal('');
  }
  if (name === 'includes' && base.sort === 'String' && actual.length === 1 && actual[0].sort === 'String')
    return scalar('Bool', `(str.contains ${base.term} ${actual[0].term})`, [base, ...actual]);
  if (name === 'includes' && base.items && actual.length === 1)
    return fold(
      'or',
      base.items.map((item) => sameKey(item, actual[0])),
    );
  if (base.entries && actual.length === 1 && ['get', 'has'].includes(name)) {
    const matches = base.entries.map((entry) => sameKey(entry.key, actual[0]));
    if (name === 'has') {
      let found = 'false';
      for (const [i, match] of matches.entries()) {
        if (!match.term) return match;
        const present = String(!base.entries[i].deleted);
        found =
          match.term === 'false'
            ? found
            : match.term === 'true'
              ? present
              : `(ite ${match.term} ${present} ${found})`;
      }
      return scalar('Bool', found, [base, ...actual]);
    }
    let result: Value = { type: { kind: 'Undefined' }, deps: [] };
    for (const [i, match] of matches.entries()) {
      if (match.term === 'false') continue;
      if (match.term === 'true')
        result = base.entries[i].deleted ? { type: { kind: 'Undefined' }, deps: [] } : base.entries[i].value;
      else if (
        !base.entries[i].deleted &&
        !match.gap &&
        result.term &&
        result.sort &&
        result.sort === base.entries[i].value.sort
      )
        result = scalar(result.sort, `(ite ${match.term} ${base.entries[i].value.term} ${result.term})`, [
          match,
          result,
          base.entries[i].value,
        ]);
      else result = gap(match.gap ?? 'Map lookup may be missing for this key');
    }
    return depend(result, [base, ...actual]);
  }
  return gap(`Unsupported ${name} receiver, arguments or collection shape`);
}

export function sameKey(a: Value, b: Value): Value {
  if (a.gap || b.gap) return gap(a.gap ?? b.gap!);
  if (!a.sort || !b.sort) return gap('Collection key needs scalar identity');
  if (a.sort !== b.sort) return literal(false);
  if (a.term === b.term) return literal(true);
  if (a.sort === 'String' && a.constant !== undefined && b.constant !== undefined)
    return literal(a.constant === b.constant);
  if (a.integerLength || b.integerLength) {
    const left = exactInteger(a), right = exactInteger(b);
    if (left && right) return scalar('Bool', `(= ${left.term} ${right.term})`, [a,b]);
  }
  if (a.sort === 'Float64')
    return scalar(
      'Bool',
      `(or (fp.eq ${a.term} ${b.term}) (and (fp.isNaN ${a.term}) (fp.isNaN ${b.term})))`,
      [a, b],
    );
  return scalar('Bool', `(= ${a.term} ${b.term})`, [a, b]);
}

function fold(op: 'and' | 'or', values: Value[]): Value {
  const failed = values.find((x) => x.gap || !x.term);
  if (failed) return gap(failed.gap ?? 'Unmodeled boolean operand', values);
  if (!values.length) return literal(op === 'and');
  if (values.some((v) => v.term === (op === 'and' ? 'false' : 'true'))) return literal(op === 'or');
  return scalar(
    'Bool',
    values.length === 1 ? values[0].term! : `(${op} ${values.map((x) => x.term).join(' ')})`,
    values,
  );
}

// Write through all local aliases. A nested reference would require a heap model.
export function updateCollection(
  env: Map<string, Value>,
  base: Value,
  key: Value,
  value: Value,
  deleted = false,
): Value {
  if (!base.entries || key.gap || !key.sort || value.gap || !(value.sort || value.fields || value.items || value.entries || ['Undefined','Null'].includes(value.type?.kind ?? '')))
    return gap('Collection mutation requires a local collection and a scalar key and supported value');
  function embedded(v: Value): boolean {
    if (v.viewOf?.entries === base.entries) return true;
    return [
      ...Object.values(v.fields ?? {}),
      ...(v.items ?? []),
      ...(v.entries ?? []).map((e) => e.value),
    ].some((child) => child.entries === base.entries || embedded(child));
  }
  if (embedded(value) || [...env.values()].some(embedded))
    return gap('Collection is reachable through a nested alias');
  const updated = {
    ...base,
    entries: [...base.entries, { key, value, deleted }],
    deps: dependencies([base, key, value]),
  };
  for (const [name, v] of env) if (v.entries === base.entries) env.set(name, updated);
  return updated;
}
