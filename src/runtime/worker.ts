import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { serialize } from 'node:v8';
import { pathToFileURL } from 'node:url';
import type { Type } from '../ir.js';
import { snapshot } from './index.js';
import { AssertionFailed, Discarded, observe, registry, type Observation } from './registration.js';
import type { Batch, ReplayRequest, ReplayResult, ReplayTarget } from './protocol.js';

function hydrate(value: unknown, type: Type): unknown {
  if (type.kind === 'Int') {
    if (typeof value !== 'bigint' && typeof value !== 'string' && !Number.isSafeInteger(value))
      throw new TypeError('Invalid bigint witness');
    return BigInt(value as string | number | bigint);
  }
  if (type.kind === 'Record' && value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, type.fields[k] ? hydrate(v, type.fields[k]) : v]),
    );
  }
  if (type.kind === 'Seq' && Array.isArray(value)) return value.map((item) => hydrate(item, type.items[0]));
  return value;
}

// Keep ordinary JSON values readable. The V8 fallback retains cyclic graphs
// and cross-argument aliases that cannot be represented as JSON input tuples.
function witnessArgs(tuple: readonly unknown[]): unknown[] {
  const seen = new WeakSet<object>();
  try {
    return JSON.parse(
      JSON.stringify(tuple, (_, value) => {
        if (typeof value === 'bigint') return value.toString();
        if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) {
          return { number: Object.is(value, -0) ? '-0' : String(value) };
        }
        if (value === undefined) return { undefined: true };
        if (value && typeof value === 'object') {
          if (seen.has(value)) throw new Error('Graph contains shared references');
          seen.add(value);
        }
        return value;
      }),
    );
  } catch {
    const graph = serialize(tuple).toString('base64');
    return tuple.map((_, index) => ({ v8_tuple_base64: graph, argument: index }));
  }
}

function replay(
  target: ReplayTarget,
  mode: ReplayResult['mode'],
  cases: Iterable<readonly unknown[]>,
  maxCases: number,
): ReplayResult {
  const batches = new Map<string, Batch>();
  const result: ReplayResult = { name: target.name, mode, batches: [] };
  const digest = createHash('sha256');
  let attempted = 0;
  try {
    for (const tuple of cases) {
      if (attempted++ >= maxCases) {
        result.incomplete = `Host case limit ${maxCases} reached`;
        break;
      }
      const events: Observation[] = [];
      let outcome: Batch['outcome'] = 'returned';
      let error: string | undefined;
      observe(events);
      try {
        if (!Array.isArray(tuple) || tuple.length !== target.params.length)
          throw new TypeError('Expected one positional argument tuple matching the property parameters');
        const args = mode === 'replay' ? tuple.map((v, i) => hydrate(v, target.params[i].type)) : tuple;
        const inputs = snapshot(args);
        const encoded = serialize(inputs);
        digest.update(String(encoded.length)).update(':').update(encoded);
        const returned = registry.get(target.name)!.run(...inputs);
        if (returned && typeof (returned as PromiseLike<unknown>).then === 'function') {
          Promise.resolve(returned).catch(() => {});
          throw new TypeError('Host properties must run synchronously');
        }
      } catch (err) {
        outcome = err instanceof Discarded ? 'rejected' : err instanceof AssertionFailed ? 'failed' : 'error';
        if (outcome === 'error') error = String(err);
      } finally {
        observe();
      }
      const key = JSON.stringify([outcome, events, error]);
      const known = batches.get(key);
      if (known) {
        known.count++;
        continue;
      }
      const batch: Batch = { outcome, events, count: 1, error };
      if (outcome === 'error' || events.some((site) => !site[3])) {
        // Capture now: generators may reuse and modify a tuple between yields.
        if (Array.isArray(tuple)) {
          try {
            batch.args = witnessArgs(tuple);
          } catch {
            result.incomplete = 'Host could not serialize the concrete argument tuple';
          }
        }
      }
      batches.set(key, batch);
    }
  } catch (err) {
    result.incomplete = String(err);
  }
  result.inputDigest = digest.digest('hex');
  result.batches = [...batches.values()];
  return result;
}

const request: ReplayRequest = JSON.parse(readFileSync(0, 'utf8'));
await import(pathToFileURL(request.entry).href);
const results: ReplayResult[] = [];
for (const target of request.targets) {
  const property = registry.get(target.name);
  if (!property) throw new Error(`No host registration for ${target.name}`);
  for (const mode of ['finite', 'examples'] as const) {
    if ((request.mode === 'all' || request.mode === mode) && property.cases[mode] !== undefined) {
      results.push(replay(target, mode, property.cases[mode]!, request.maxCases));
    }
  }
  if (request.mode !== 'finite') {
    if (target.witnesses.length) results.push(replay(target, 'replay', target.witnesses, request.maxCases));
    else if (target.params.length === 0 && !property.cases.examples && !property.cases.finite) {
      results.push(replay(target, 'examples', [[]], request.maxCases));
    }
  }
}
writeFileSync(3, JSON.stringify({ version: process.version, results }));
