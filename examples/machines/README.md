# Source-bound finite machines

With the repository's build and checker setup complete, run `node dist/cli.js check examples/machines --details`. To change only the scheduler, run `node dist/cli.js check examples/machines/request.py --config examples/machines/unfair.json --details`. Each property links to its own result manifest containing the exact TLA+ module, TLC configuration and output, and the node-to-source map. Copy the saved module and configuration into one directory as `Machine.tla` and `Machine.cfg` to check them directly with `java -cp /path/to/tla2tools.jar tlc2.TLC -workers 1 -config Machine.cfg Machine`.

## Module declarations

Put declarations in a Python module docstring or a TypeScript header block comment. Each declaration occupies one line. A property expression can also appear on the line immediately following its header.

```text
@module Transfer
verify: bounded_proved
state left = s.debit
state right = s.credit
init left = 1
init right = 0
operations: transfer
invariant Total: left + right == 1
invariant Quiescent on transfer[entry, exit]: left + right == 1
```

- `state name = parameter.field` maps a scalar abstract field to a field on the operation's typed, ordinary mutable record. `init name = literal` supplies one initial Boolean, bounded integer or double-quoted string per field. Both declarations are recorded with their source positions. A module can use `targets.<module>.bounds.<name>` in its project configuration to override the default integer interval. A reachable write beyond the interval makes exploration incomplete.
- `operations: a, b` binds declaration names from the module file or full `project/path.py::symbol` identifiers from the analyzed inputs. Each operation takes one record parameter. The source body determines updates and actual returns or rejections. Supported bodies include scalar locals, field reads and writes, conditionals, integer arithmetic, Boolean operators, return, assertions and recognized raises. The modeled environment can invoke ordinary operations on any state, including one that fails a caller precondition. A function contract adds a separate obligation at actual source call sites.
- Ordinary operations interleave at entry, source statements and exits, with at most one active invocation per bound operation. An explicit `atomic: a, b` declares indivisible execution of the selected operations and appears in the evidence assumptions. Python assertions respect the run's `asserts` setting. Model scope assumes plain typed record access and interference through the selected operations. Unbound writes or unknown effects in participating source files produce coverage gaps.
- `invariant Name: P` observes the initial state and every reachable step. `on op[entry, return, reject, exit]` selects the union of the requested boundaries. `exit` includes both modeled exit kinds. Within a boundary property, `old(x)` reads the selected invocation's entry snapshot, including when a different operation ran in between.
- `temporal Name: always P`, `temporal Name: eventually P` and `temporal Name: P leads_to Q` are TLC properties on infinite behaviors. `task finish when ready` binds a concrete task to its source operation. The predicate controls admission at idle entry. Once admitted, its remaining instructions are schedulable until exit. Default weak fairness applies separately to each declared task's scheduling steps. Unscheduled tasks and ordinary operation arrivals have no implicit progress guarantee. Stuttering is always available. A missing enqueue therefore remains observable even with weak fairness.
- Predicates use mapped names, parentheses, literals, `+`, `-`, `*`, comparisons, `and`/`or`/`not` or `&&`/`||`/`!`. Both `==` and `===` are accepted. Integer literals may use the `n` suffix. A `verify` target controls the evidence gate. Successful exhaustive TLC checks supply `bounded_proved`.

## Expected observations

| Input | Observation |
| --- | --- |
| [initial.py](initial.py) | Zero steps. The initial balance is −1. |
| [ledger.py](ledger.py) | Two atomic steps. Closing the account and then returning normally from withdrawal violates `OnlyOpenWithdrawals`. |
| [caller.py](caller.py) | The concrete call after closing the account violates the callee's `require s.open`. |
| [transfer.ts](transfer.ts) | The first write breaks `Total`. The sum recovers by exit and `BoundaryTotal` holds. |
| [atomic_transfer.ts](atomic_transfer.ts) | `Total` holds under the reported atomic-transfer assumption. |
| [request.py](request.py) | With weak fairness, the ready request completes. With [unfair.json](unfair.json), a pending request can stutter forever. |
| [missing_enqueue.py](missing_enqueue.py) | The accepted request never becomes ready. TLC returns a repeating counterexample under default fairness. |

The backend enumerates the reachable finite relation before checking it. TLC executes `Init`, the per-operation transition actions, stuttering, fairness and the selected invariant or temporal formula. Each counterexample contains the initial state, source-mapped steps, and, for a liveness failure, a zero-based loop start and a closed cycle. The graph map records invocation program counters, snapshots, source instructions and concrete state values. Configured graph limits, an unsupported reachable statement, and an incomplete TLC run produce coverage gaps. A property earns bounded evidence only after TLC reports successful model checking.
