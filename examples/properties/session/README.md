# Two calls to Z3Session.run

Run `npm run build` and then `node dist/cli.js test examples/properties/session/session.verify.ts --mode symbolic --details`. The property constructs one session, registers its real `run` method, and submits two calls on that instance.

`v.serialUse(run, 'request')` checks that a call entering `this.request` has exclusive use until its `finish` callback clears `this.pending`. The model tracks each call's lifetime separately from the shared pending slot. The companion reachability check looks for B's submission while A already has an active request. The serial-use check also requires a schedule in which both calls complete.

The `delimitedReply` environment can delay a matching stdout reply until a later turn. It supplies a successful, in-limit reply for the current pending request. The evidence lists its assumptions about process failures, timers, IO, built-in promises and callback execution. Changes to queueing, child setup, reply observation or cleanup outside the supported syntax produce a source-mapped coverage gap.

The `backend_artifact` in each evidence row identifies a JSON archive with the extracted instructions, their source ranges and versions, every reachable state and transition, and the witness for overlapping submissions. With the supported direct-call mutation `const next = this.request(query, timeout)`, the trace shows A start, then B start while A is still active. Run `node --test tests/property-scheduler.test.mjs` after building to replay the original, that mutation, and the unsupported-source cases against pinned source snapshots.
