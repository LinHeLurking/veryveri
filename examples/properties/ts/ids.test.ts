import { v } from 'veryveri';
import { uniqueIds, tableRows, type Row } from './ids.js';
import { deliver } from './delivery.js';

function pairwiseDistinct(rows: Row[]): boolean {
  return rows.every((row, i) => rows.slice(i + 1).every(other => row.id !== other.id));
}

v.property('uniqueIds matches pairwise comparison', (rows: Row[]) => {
  const before = v.snapshot(rows);
  const actual = uniqueIds(rows);
  v.ensure(actual === pairwiseDistinct(before));
}, {examples: [[[]], [[{id: 'a'}]], [[{id: 'a'}, {id: 'a'}]]]});

v.property('delivery has distinct IDs', (rows: Row[]) => {
  const delivered = deliver(rows);
  v.ensure(pairwiseDistinct(delivered));
}, {examples: [[[]], [[{id: 'a'}, {id: 'a'}]]]});

v.property('table values have distinct IDs', (rows: Row[]) => {
  const values = tableRows(rows);
  v.ensure(pairwiseDistinct(values));
}, {examples: [[[]], [[{id: 'a'}, {id: 'a'}]]]});
