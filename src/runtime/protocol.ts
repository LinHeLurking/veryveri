import type { NativeProperty } from '../properties/ir.js';
import type { Observation } from './registration.js';

export type HostMode = 'all' | 'examples' | 'finite';
export interface ReplayTarget {
  name: string;
  params: NativeProperty['params'];
  witnesses: unknown[][];
}
export interface ReplayRequest {
  entry: string;
  mode: HostMode;
  maxCases: number;
  targets: ReplayTarget[];
}
export interface Batch {
  outcome: 'returned' | 'rejected' | 'failed' | 'error';
  events: Observation[];
  count: number;
  args?: unknown[];
  error?: string;
}
export interface ReplayResult {
  name: string;
  mode: 'finite' | 'examples' | 'replay';
  batches: Batch[];
  inputDigest?: string;
  incomplete?: string;
}
