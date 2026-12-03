import { uniqueIds, type Row } from './ids.js';

export function deliver(rows: Row[]): Row[] {
  return uniqueIds(rows) ? rows : [];
}
