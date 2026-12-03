import { ensure, property, requireCondition } from './registration.js';
export { ensure, property, requireCondition as require };

/** Snapshot a plain data graph, retaining aliases within the copy. */
export function snapshot<T>(value: T): T {
  const copies = new WeakMap<object, object>();
  function clone(item: unknown): unknown {
    if (typeof item === 'function' || typeof item === 'symbol')
      throw new TypeError('v.snapshot expects value data');
    if (item === null || typeof item !== 'object') return item;
    if (copies.has(item)) return copies.get(item);
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype) {
      throw new TypeError('v.snapshot supports plain records and arrays');
    }
    const array = Array.isArray(item);
    const copy = array ? new Array(item.length) : Object.create(prototype);
    copies.set(item, copy);
    for (const key of Reflect.ownKeys(item)) {
      if (array && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
      if (typeof key === 'symbol' || !descriptor.enumerable || !('value' in descriptor)) {
        throw new TypeError('v.snapshot requires enumerable data fields');
      }
      Object.defineProperty(copy, key, { ...descriptor, value: clone(descriptor.value) });
    }
    if (array) Object.defineProperty(copy, 'length', Object.getOwnPropertyDescriptor(item, 'length')!);
    if (!Object.isExtensible(item)) Object.preventExtensions(copy);
    return copy;
  }
  return clone(value) as T;
}

// Temporal declarations are collected from source. Importing a test must never
// construct its model or execute an operation in order to register a property.
export function model(
  _options: { initial: unknown; submissions?: number; environment?: string },
  _declarations: () => void,
): void {}
export function operation<F extends (...args: any[]) => unknown>(
  fn: F,
  _options?: { atomic?: boolean; enabled?: (...args: Parameters<F>) => boolean },
): F {
  return fn;
}
export function weakFair(_operation: unknown): void {}
export function invariant(_predicate: unknown): void {}
export function leadsTo<T>(_antecedent: (state: T) => boolean, _consequent: (state: T) => boolean): void {}
export function serialUse(_operation: unknown, _resource: string): { kind: 'serialUse' } {
  return { kind: 'serialUse' };
}

export const v = {
  property,
  require: requireCondition,
  ensure,
  snapshot,
  model,
  operation,
  invariant,
  weakFair,
  leadsTo,
  serialUse,
};
