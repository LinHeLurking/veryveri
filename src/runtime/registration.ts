export interface Cases<Args extends unknown[]> {
  examples?: Iterable<Readonly<Args>>;
  finite?: Iterable<Readonly<Args>>;
}

interface Registration {
  run: (...args: unknown[]) => unknown;
  cases: Cases<unknown[]>;
}

export const registry = new Map<string, Registration>();
export class Discarded extends Error {}
export class AssertionFailed extends Error {}
export type Observation = [file: string, line: number, column: number, passed: boolean];
let current: Observation[] | undefined;

export function observe(events?: Observation[]) {
  current = events;
}

export function property<Args extends unknown[]>(
  name: string,
  run: (...args: Args) => void,
  cases: Cases<NoInfer<Args>> = {},
): void {
  if (registry.has(name)) throw new Error(`Duplicate veryveri property ${name}`);
  registry.set(name, { run: run as Registration['run'], cases });
}

export function requireCondition(condition: boolean): void {
  if (typeof condition !== 'boolean') throw new TypeError('v.require expects a boolean');
  if (!condition) throw new Discarded('precondition rejected this input');
}

export function ensure(condition: boolean): void {
  if (typeof condition !== 'boolean') throw new TypeError('v.ensure expects a boolean');
  if (current) {
    // Node resolves inline source maps before it formats this frame.
    const site = new Error().stack?.split('\n')[2]?.match(/(?:\(|at )((?:file:\/\/|\/).*?):(\d+):(\d+)\)?$/);
    if (!site) throw new Error('Unable to locate v.ensure call');
    current.push([site[1], Number(site[2]), Number(site[3]), condition]);
  }
  if (!condition) throw new AssertionFailed('v.ensure failed');
}
