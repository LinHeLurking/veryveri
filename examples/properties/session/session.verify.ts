import { v } from 'veryveri';
import { Z3Session } from '../../../src/function/z3-session.js';

v.model({
  initial: () => new Z3Session('z3'),
  submissions: 2,
  environment: 'delimitedReply',
}, () => {
  const run = v.operation(Z3Session.prototype.run);
  v.invariant(v.serialUse(run, 'request'));
});
