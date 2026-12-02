import { spawnSync } from 'node:child_process';
import type { AstParseOptions } from '../ir.js';

export function pythonRuntime<T>(worker: string, input: unknown): T | undefined {
  const run = spawnSync('python3', ['-I', '-c', worker], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 1000,
    maxBuffer: 262144,
  });
  if (run.status !== 0) return;
  try {
    return JSON.parse(run.stdout) as T;
  } catch {
    return;
  }
}

export type AstValue =
  | null
  | boolean
  | string
  | AstValue[]
  | { integer: string }
  | { floating: string }
  | { node: string; fields: Record<string, AstValue> };

const parseWorker = `import ast,json,sys
source,options=json.load(sys.stdin)
def encode(v):
    if isinstance(v,ast.AST):
        return {'node':type(v).__name__,'fields':{k:encode(getattr(v,k)) for k in v._fields+v._attributes if hasattr(v,k)}}
    if type(v) is list: return [encode(i) for i in v]
    if v is None or type(v) in (bool,str): return v
    if type(v) is int: return {'integer':str(v)}
    if type(v) is float: return {'floating':repr(v)}
    raise TypeError
if 'feature_version' in options: options['feature_version']=tuple(options['feature_version'])
tree=ast.parse(source,**options)
if sum(1 for _ in ast.walk(tree))>128: raise ValueError
print(json.dumps(encode(tree)))`;

const parseCache = new Map<string, AstValue>();
export function parsePythonAst(source: string, options: AstParseOptions): AstValue | undefined {
  if (source.length > 1024) return;
  const key = JSON.stringify([source, options]);
  const prior = parseCache.get(key);
  if (prior !== undefined) return prior;
  const tree = pythonRuntime<AstValue>(parseWorker, [source, options]);
  if (tree !== undefined) {
    if (parseCache.size >= 128) parseCache.clear();
    parseCache.set(key, tree);
  }
  return tree;
}
