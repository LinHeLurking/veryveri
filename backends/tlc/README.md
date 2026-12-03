# TLC backend

`check(task)` for temporal tasks: read the `vv` module and the task JSON, build a
finite-state TLA+ model from the declared operations, run TLC, and return a
result per `core/verification/Result.h`.

The process interface is the core's backend protocol:

```text
veryveri-tlc [--artifact-dir DIR] [--java java] [--tla-tools tla2tools.jar] \
             <task.json> <module.mlir> <result.json>
```

Exit code 0 means a result file was written; the outcome is in the JSON. A
non-zero exit means the backend could not produce a result at all.

## What the task must carry

`veryveri.task` version 1, `kind = "temporal"`, and the `temporal` payload:
model name, operations, environment actions, property, bounds. The header's
`limits` gives `timeout_ms`, `max_states` and `max_depth`.

## How the model is built

| IR | Model |
| --- | --- |
| `vv.model` state type `!vv.record<...>` | one `VARIABLES` entry per field |
| `vv.init` | `Init`, evaluated by constant folding over `vv.int.const`/`vv.construct`/`arith.constant` |
| `vv.operation @op = @f` | one action `op`, translated from the body of `@f`; one call is one atomic step |
| `vv.require` / `vv.assume` in `@f` | the action's enabled condition (the declared `task ... when ...`) |
| a step function returning the state record | `field' = <expression>` per field |
| a step function returning something else | a stuttering step (`UNCHANGED vars`): it observes the state |
| `vv.env_action` | a step in `Next` that stutters (see the assumption below) |
| `vv.invariant "N"` | `Inv_N`, checked with `INVARIANT` in the `.cfg` |
| `vv.temporal "N"` (`always`, `eventually`, `leads_to`) | `Prop_N` as `[](P)`, `<>(P)`, `(P) ~> (Q)`, checked with `PROPERTY` |

The modelled body subset is: `vv.field`, `vv.int.const`, `vv.string.const`,
`arith.constant`, `vv.add/sub/mul/div/rem`, `vv.cmp`, `vv.construct`,
`vv.snapshot`/`vv.old` (identity), `vv.require`/`vv.assume`, `scf.if` with
results, `func.call`/`vv.call` to another function in the same module (inlined,
depth 8), and `func.return`/`vv.yield`. `vv.ensure` and `vv.observe` are
transparent: they do not change state.

Everything else — loops, `cf` branches, multi-block functions, recursion,
`vv.opaque_call`, `vv.quantify`, `vv.unsupported`, a `vv.require` inside a
conditional branch, division by a literal zero, an operation whose function is
missing, or a task operation list that is not exactly the declared one — is a
**coverage gap** with its source location. When any gap exists the model is not
checked at all: the result is `unknown` with the gaps as open obligations. Such
a model is never approximated into a bounded claim.

## Fixed semantics

* **Fairness.** Weak fairness is fixed by the runtime and identical for every
  project and model: the generated module carries `WF_vars(step)` for every
  declared operation step, environment steps are not fair, and there is no flag
  to change it. The module and the result's assumptions say so.
* **Atomicity.** Every model-derived result (`bounded_proved`, `violated`,
  `incomplete`) carries the premise: the declared operations are atomic relative
  to each other in production, the developer guarantees it, and this backend
  does not check the implementation's synchronisation. It is in `scope`, in the
  assumptions (`proof.premises`), and in the generated module's header, and it
  names the participating operations exactly as declared.
* **Finite domain.** Integer fields are restricted to the task's
  `lowerBound..upperBound` (default `-8..8`). A step whose successor leaves the
  range is not taken, so the exploration covers the declared finite domain only;
  this is stated in `scope`, in the assumptions and in the module.
* **Quiescence.** `CHECK_DEADLOCK FALSE`: a state where no declared operation is
  enabled is a legal terminal state in this model, and liveness is judged by the
  declared temporal goals.

## Outcomes

| TLC says | Result |
| --- | --- |
| `Model checking completed. No error has been found.` | `bounded_proved`, with generated/distinct states and depth |
| `Error: Invariant ... is violated.` / `Temporal properties were violated.` | `violated`, with the trace mapped to declared operations, their declaration sites and states in declared field order |
| killed by the task timeout | `incomplete`, stop reason `timeout`, never a proof |
| state or depth budget exceeded | `incomplete`, stop reason names the budget, never a proof |
| checker killed, config or spec error, JVM missing | `tool_error` in `errors`, which says nothing about the program |

TLC has no max-states or max-depth switch in breadth-first mode, so the state and
depth budgets are enforced as a scope check after a completed run: a run that
exceeded the task's declared budget is reported `incomplete` with the actual
counts instead of `bounded_proved`. A timeout is a real stop: the process is
killed and the last partial counts (if TLC printed any) are reported.

## Artifacts

Written to `<artifact-dir>/tlc-<claim>/`: `<model>.tla`, `<model>.cfg` and
`tlc.log`. The result lists them with content digests. A model that was not
checked produces no artifact, so no digest of an uncheckable model can be taken
for evidence.

## Tests

`tests/tlc/run_acceptance.py` runs the design's acceptance scenario (DESIGN §12,
item 4 of `mlir-migration.md`): a–g in `run_acceptance.py`, models in
`tests/tlc/models/`, tasks in `tests/tlc/tasks/`. It is registered with ctest as
`vv-tlc-acceptance`.

## Needed from the core

1. **`assumptions` on `BackendResult`.** The protocol has no top-level
   assumptions field; the atomicity premise currently travels in `scope` and in
   `proof.premises`, which the driver copies into evidence assumptions. A
   first-class `assumptions` field would stop a bounded result from having to
   carry proof facts.
2. **Environment actions need a transition body.** `vv.env_action` carries only a
   description, so its effect on the model state cannot be derived and it is
   modelled as stuttering, with an explicit assumption. An effect that names the
   fields it may change, or an optional region, would let the backend model it
   exactly.
3. **A declared enabled predicate.** Today the enabled condition is read from
   `vv.require` in the step body. `v.operation(f, enabled=...)` in the frontends
   needs an IR home (an `enabled` region or attribute on `vv.operation`).
4. **Task `initial` format.** `TemporalPayload.initial` is an unstructured
   string; the model's `vv.init` is authoritative and the task's reference is
   informational. A structured initial state (or an SSA reference) would let the
   backend check that the two agree.
5. **Routing.** `tools/veryveri-verify` derives logic tasks from `vv.ensure`
   only; temporal models are not yet turned into tasks there.

## Deferred

* State/depth budgets are checked after a completed run, not enforced during it
  (no TLC switch for it). Depth-first iterative deepening (`-dfid`) is not used
  because it changes the exploration strategy the design's acceptance case
  expects.
* `vv.invariant` with an operation-boundary selector (`on transfer[entry, exit]`)
  is reported as unmodelled rather than approximated.
* Refinement and compatibility goals, and stuttering-sequence fairness beyond
  `WF_vars`, are outside this version.
* `vv.string.const` state fields are emitted as TLA+ strings but not bounded by
  the integer range.

## Building

`backends/tlc/CMakeLists.txt` builds `veryveri-tlc`. Until it is wired into the
top-level build, `backends/tlc/dev/CMakeLists.txt` configures the same target
plus the acceptance test in a standalone tree:

```text
cmake -S backends/tlc/dev -B build-tlc -G Ninja \
      -DMLIR_DIR=/data/toolchain/llvm/lib/cmake/mlir \
      -DLLVM_DIR=/data/toolchain/llvm/lib/cmake/llvm
ninja -C build-tlc -j 16
ctest --test-dir build-tlc --output-on-failure
```
