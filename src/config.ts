import { readFileSync } from 'node:fs';
import type { Config } from './ir.js';

export const defaults: Config = {
  maxDowngrade: 1,
  asserts: true,
  bounds: [-8, 8],
  timeoutMs: 15000,
  fairness: true,
  maxStates: 100000,
  maxDepth: 100,
  trust: 'allow',
  audits: {},
};

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`${name} must be an object`);
  return value as Record<string, unknown>;
}

/**
 * @contract
 * verify: bounded_proved
 * bounds: value.length=0..2
 * ensure Number.isSafeInteger(result[0]) && Number.isSafeInteger(result[1]) && result[0] <= result[1]
 */
function interval(value: unknown, name: string): [number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    !Number.isSafeInteger(value[0]) ||
    !Number.isSafeInteger(value[1]) ||
    value[0] > value[1]
  ) {
    throw Error(`${name} must be an inclusive pair of integers in ascending order`);
  }
  return [value[0], value[1]];
}

export function loadConfig(path?: string): Config {
  const config = structuredClone(defaults);
  if (!path) return config;
  const raw = object(JSON.parse(readFileSync(path, 'utf8')), path);
  const aliases: Record<string, string> = {
    max_downgrade: 'maxDowngrade',
    timeout_ms: 'timeoutMs',
    max_states: 'maxStates',
    max_depth: 'maxDepth',
  };
  for (const [key, value] of Object.entries(raw)) {
    const name = aliases[key] ?? key;
    switch (name) {
      case 'maxDowngrade':
      case 'maxStates':
      case 'maxDepth':
      case 'timeoutMs':
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
          throw Error(`invalid ${key}`);
        config[name] = value;
        break;
      case 'asserts':
      case 'fairness':
        if (typeof value !== 'boolean') throw Error(`invalid ${key}`);
        config[name] = value;
        break;
      case 'bounds':
        config.bounds = interval(value, key);
        break;
      case 'trust':
        if (value !== 'deny' && value !== 'approved' && value !== 'allow')
          throw Error('trust must be allow, approved or deny');
        config.trust = value;
        break;
      case 'audits': {
        const entries = Object.entries(object(value, key));
        if (entries.some(([, digest]) => typeof digest !== 'string'))
          throw Error('audit digests must be strings');
        config.audits = Object.fromEntries(entries) as Record<string, string>;
        break;
      }
      case 'targets': {
        const targets: NonNullable<Config['targets']> = Object.create(null);
        for (const [symbol, target] of Object.entries(object(value, key))) {
          const options = object(target, symbol);
          if (Object.keys(options).some((k) => k !== 'bounds'))
            throw Error(`unknown target option on ${symbol}`);
          const bounds = Object.fromEntries(
            Object.entries(object(options.bounds, 'bounds')).map(([param, limits]) => [
              param,
              interval(limits, param),
            ]),
          );
          targets[symbol] = { bounds };
        }
        config.targets = targets;
        break;
      }
      default:
        throw Error(`unknown configuration key ${key}`);
    }
  }
  return config;
}
