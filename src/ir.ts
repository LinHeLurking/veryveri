/** 1-based, half-open source range in a specific UTF-8 source snapshot. */
export interface Loc {
  version?: string;
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export type Type =
  | { kind: 'Int' | 'Bool' | 'Float64' | 'String' | 'Unknown' | 'Opaque' | 'Never' | 'Null' | 'Undefined' }
  | { kind: 'TypeScriptNode'; kinds: number[] }
  | { kind: 'PythonAST'; classes?: string[] }
  | { kind: 'NonNumber' | 'Hole' }
  | { kind: 'RuntimeTag'; tag: 'function' | 'symbol' | 'object' }
  | { kind: 'Literal'; values: (string | number | boolean)[] }
  | { kind: 'RecordRef'; name: string }
  | {
      kind: 'Record';
      /** Binds a reference to an enclosing recursive record in this finite schema. */
      recordName?: string;
      fields: Record<string, Type>;
      mutable: boolean;
      astClass?: string;
      excludedAstClasses?: string[];
      syntaxKind?: number | 'other';
      excludedKinds?: number[];
    }
  | {
      kind: 'Option' | 'Union' | 'Seq' | 'Set' | 'Map';
      items: Type[];
      absent?: ('Null' | 'Undefined')[];
      length?: number;
      elements?: Type[];
      pythonList?: boolean;
      stringDictionary?: boolean;
    };

export type AstKindTest =
  | { language: 'typescript'; kinds: number[] }
  | { language: 'python'; classes: string[] };

export interface RegexSpec {
  method: string;
  pattern: string;
  flags?: string;
  replacement?: 'text' | 'spaces' | 'hexCodePoint';
}

export interface AstParseOptions {
  mode?: 'eval' | 'exec' | 'single';
  feature_version?: [number,number];
}

/** Integers retain their decimal spelling. Field and call nodes carry a name in value. */
export interface Expr {
  /** Distinguish adjacent Python surrogate code points from a single astral scalar in JSON. */
  codePoints?: number[];
  operators?: string[];
  argNames?: string[];
  awaited?: boolean;
  op: string;
  args: Expr[];
  regex?: RegexSpec;
  nodeTest?: AstKindTest;
  parseOptions?: AstParseOptions;
  value?: string | boolean;
  type?: Type;
  loc: Loc;
}

// Older emitted IR stores the same predicate as a comma-separated op argument.
export function astKindTest(e: Expr): AstKindTest | undefined {
  if (e.op === 'nodeIs') return e.nodeTest;
  if (e.op === 'tsKind') return {language:'typescript',kinds:String(e.value).split(',').map(Number)};
  if (e.op === 'astIs') return {language:'python',classes:String(e.value).split(',')};
}

export interface Stmt {
  kind:
    | 'assign'
    | 'if'
    | 'select'
    | 'case'
    | 'return'
    | 'raise'
    | 'assert'
    | 'try'
    | 'expr'
    | 'unsupported'
    | 'pass'
    | 'each'
    | 'break'
    | 'continue';
  loc: Loc;
  selection?: 'first' | 'fallthrough';
  target?: string; // A dotted target writes a record field.
  expr?: Expr;
  body?: Stmt[];
  otherwise?: Stmt[];
  handlers?: { type: string; body: Stmt[] }[];
  final?: Stmt[];
  reason?: string; // Exception class for raise, explanation for unsupported.
}

export type Level = 'runtime_checked' | 'bounded_proved' | 'proved';
export type Bounds = Record<string, [number, number]>;

export interface Clause {
  kind: 'require' | 'ensure';
  expr: Expr;
  text: string;
  loc: Loc;
  reject: boolean;
}

export interface Fn {
  name: string;
  symbol: string;
  language: 'python' | 'typescript';
  loc: Loc;
  params: { name: string; type: Type }[];
  returns: Type;
  body: Stmt[];
  clauses: Clause[];
  nested?: Fn[];
  captures?: string[];
  receiver?: string;
  async?: boolean;
  defaults?: Record<string, Expr>;
  assumptions?: string[];
  intent?: Level;
  unsafe?: boolean;
  budget?: number;
  bounds?: Bounds;
  modifies?: string;
  raises?: string;
  trustReason?: string;
  effect: string;
}

export interface ModuleBinding {
  initializer: Expr;
  exported: boolean;
  uses: ('readMember' | 'other')[];
}

export interface SourceIR {
  globals?: Record<string, Expr>;
  moduleBindings?: Record<string, ModuleBinding>;
  version: 1;
  sourceVersion?: string;
  file: string;
  functions: Fn[];
  moduleSpec?: string;
  diagnostics: { message: string; loc: Loc }[];
}

export interface Config {
  maxDowngrade: number;
  asserts: boolean;
  bounds: [number, number];
  timeoutMs: number;
  fairness: boolean;
  maxStates: number;
  maxDepth: number;
  audits: Record<string, string>;
  trust: 'allow' | 'approved' | 'deny';
  targets?: Record<string, { bounds?: Bounds }>;
}

export interface Evidence {
  claim_id: string;
  judgment: string;
  symbol: string;
  predicate: string;
  source_origin: Loc;
  observation_events: string[];
  path_condition: string;
  applicability: string;
  target_level: Level;
  own_level: Level | null;
  effective_level: Level | null;
  policy_result: 'satisfied' | 'accepted_with_downgrade' | 'unsafe' | 'unmet' | 'violated' | 'unknown';
  max_downgrade?: number;
  policy_reasons?: string[];
  scope: string;
  assumptions: string[];
  dependencies: string[];
  dependency_scopes?: Record<string, { covered: boolean; required: string; provided: string }>;
  risk_paths?: { claims: string[]; trusted_scope: TrustedScope }[];
  trusted_scopes: TrustedScope[];
  bounds: unknown;
  source_map: Loc[];
  counterexample: unknown;
  coverage_gaps: string[];
  coverage_trace?: { symbol: string; loc: Loc; reason: string }[];
  completion: boolean;
  explored_states_or_depth: unknown;
  stop_reason: string;
  backend_artifact: string | null;
  backend_result_artifact?: string;
  tool_versions: Record<string, string>;
}

export interface TrustedScope {
  symbol: string;
  loc: Loc;
  contract: string;
  reason: string;
  digest: string;
  audit_status: 'approved' | 'stale' | 'unaudited';
}

export interface RunContext {
  config: Config;
  sources: Map<string, string>;
  artifact: (name: string, contents: string) => string;
}
