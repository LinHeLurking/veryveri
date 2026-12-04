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
| `vv.model … attributes {bounds = {amount = array<i64: 0, 100>}}` | the domain the model declares per value; the explored range is it intersected with the task's iteration bounds |
| `vv.init` | `Init`, evaluated by constant folding over `vv.int.const`/`vv.construct`/`arith.constant` |
| `vv.operation @op = @f` | one action `op`, translated from the body of `@f`; one call is one atomic step. An operation named like a state field is emitted as `<op>_step` (TLA+ has one namespace); the header records the mapping and traces still name the declaration |
| `vv.operation @op = @f {kind = "environment"}` | a step in `Next` that is **not** in the fairness set and is not covered by the atomicity premise |
| `vv.require` / `vv.assume` in `@f` | the action's enabled condition (the declared `task ... when ...`) |
| a step function returning the state record | `field' = <expression>` per field |
| a step function returning something else | a stuttering step (`UNCHANGED vars`): it observes the state |
| `vv.env_action` | a step in `Next` that stutters and is not fair (see the assumption below) |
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
  declared operation with `kind = "operation"` (the default). Steps the
  implementation does not perform — `kind = "environment"` operations and
  description-only `vv.env_action`s — take part in `Next` but are not fair,
  because progress may not rely on an environment step being scheduled. There is
  no flag to change any of this; the module and the result's assumptions say so.
* **Atomicity.** Every model-derived result (`bounded_proved`, `violated`,
  `incomplete`) carries the premise: the declared operations are atomic relative
  to each other in production, the developer guarantees it, and this backend
  does not check the implementation's synchronisation. It is in `scope`, in the
  assumptions (`proof.premises`), and in the generated module's header, and it
  names the participating implementation operations exactly as declared.
  Environment steps are listed separately and are not covered by it.
* **Finite domain.** Integer fields are restricted to the task's
  `lowerBound..upperBound` (default `-8..8`). A step whose successor leaves the
  range is not taken, so the exploration covers the declared finite domain only;
  this is stated in `scope`, in the assumptions and in the module.
* **Quiescence.** `CHECK_DEADLOCK FALSE`: a state where no declared operation is
  enabled is a legal terminal state in this model, and liveness is judged by the
  declared temporal goals.

## The explored range, as data

A bounded conclusion states the range it covers per value, as structured data
next to the exploration facts, so a consumer can refuse inheritance outside it
without reading the scope text:

```json
"bounds": [{"variable": "amount", "lower": 0, "upper": 100}]
```

* One entry per value the exploration constrains with a numeric range, in state
  declaration order. A side is omitted when that side is unbounded.
* The range is the intersection of every source that constrains the value: the
  model's declared domain and the task's iteration bounds. A narrower task
  shrinks what is reported, because that is what was explored.
* A value with no numeric range (a boolean, a string) has no entry, and a model
  with no such value carries `"bounds": []`.
* The key is present exactly when the result is `bounded_proved`. A
  counterexample, a stopped exploration or a tool error carries no list at all,
  because it covers no range a caller could inherit. The scope text still says
  what was explored in every case.

The result schema in `core/verification/Result.h` has no field for this yet, so
the backend adds the key to the serialized result; `resultFromJSON` ignores
unknown keys, which is why the driver still runs unchanged. It should become a
typed field and be used instead of parsing the scope.

## Counterexample forms

Two forms are reported, with different trace shapes:

* **Operation boundary.** An action reaches a state that violates an invariant or
  a temporal goal. The trace starts at `<initial>` and names each executed step,
  the declared operation and where it was declared.
* **Zero step.** The initial state already violates an invariant. TLC reports
  `Invariant I is violated by the initial state:` with no trace header; the result
  carries exactly one trace entry (`state 1: <initial> … (zero-step counterexample…)`)
  and no operation is listed as executed. The level stays `none`.

Which operations a conclusion covers is stated in `scope` and in the atomicity
assumption: a model that registers `debit` and `credit` separately is atomic for
those two operations only, and its result says nothing about conservation at the
granularity of a single `transfer`.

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

## From the core, and what is still needed

Resolved by the core:

* `BackendResult.assumptions` is a first-class field; every model-derived result
  now fills it and leaves `proof` to kernel results.
* Environment behaviour stays description-only by decision: a `vv.env_action` is
  modelled as a stuttering step with an explicit assumption, and a declared
  operation can carry `kind = "environment"` when its body should be modelled
  without fairness. No driver change is needed for that: the task's `operations`
  list stays the flat list of declared operations, and the module is the source
  of truth for the kind.
* Enabledness is read from `vv.require` in the step body.
* `TemporalPayload.initial` is informational; `vv.init` is authoritative.

Still needed:

1. **A typed `bounds` field on `BackendResult`** and `resultFromJSON` reading it,
   so `tools/veryveri-verify` can take the covered range from the result instead
   of `proofs::parseBounds(result.scope)`. Until then the backend emits the key
   itself (see "The explored range, as data"); the driver ignores it.
2. **`vv.model` should verify the `bounds` attribute.** The backend reads it and
   reports a gap for anything malformed (not a pair, unknown field), but the
   dialect does not check it yet, so a frontend can emit it unchecked.
3. **The driver should hand the model's declared domain to the checker.**
   `veryveri-verify` leaves `TemporalPayload.bounds` at its default (-8..8), so a
   model that declares `amount in 0..100` is explored over 0..8 and the result
   honestly states 0..8. Either pass the declared domain as the task bounds or
   leave the bounds unset and let the model decide.
4. An operation-boundary selector (`on transfer[entry, exit]`) has no model
   semantics here yet; it is reported as unmodelled.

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
