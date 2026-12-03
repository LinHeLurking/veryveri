import { v } from 'veryveri';
import { increment } from './scalar.js';

v.property('increment increases its input', (value: bigint) => {
  v.require(value >= 0n);
  const result = increment(value);
  v.ensure(result > value);
}, {examples: [[0n], [3n]]});
