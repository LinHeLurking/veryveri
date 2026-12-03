import { v } from 'veryveri';
import { transfer, type Balances } from './transfer.js';

v.model({ initial: { debit: 1n, credit: 0n } }, () => {
  v.operation(transfer, { atomic: true });
  v.invariant((s: Balances) => s.debit + s.credit === 1n);
});
